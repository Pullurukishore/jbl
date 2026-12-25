const db = require('../models');
const { getAppSetting, setAppSetting } = require('./appSettings');

const SERIAL_METADATA_IMPORT_SETTING_KEY = 'LAST_SERIAL_METADATA_IMPORT';
const MAX_ROWS_PER_REQUEST = 50000;
const UNNEST_CHUNK_SIZE = 10000;
const MISSING_DB_VALUES = new Set(['', 'N/A', 'NA', 'NONE', 'NULL', '-']);
let putUpperIndexEnsured = false;

async function ensurePutSerialUpperIndex() {
    if (putUpperIndexEnsured) return;
    putUpperIndexEnsured = true;
    try {
        await db.sequelize.query(
            'CREATE INDEX IF NOT EXISTS idx_put_serial_upper_trim ON "put" (UPPER(TRIM(serial_number)))'
        );
    } catch {
        // Non-fatal: hash join still completes cleanly if index creation is unavailable
    }
}

function normalizeSerialKey(value) {
    if (value === undefined || value === null) return null;
    const cleaned = String(value).trim().toUpperCase();
    return cleaned ? cleaned.slice(0, 255) : null;
}

function normalizeModelKey(value) {
    if (value === undefined || value === null) return null;
    const cleaned = String(value).trim().toUpperCase();
    if (!cleaned || /^(N\/?A|NONE|NULL|-+|NOT\s+APPLICABLE)$/i.test(cleaned)) {
        return null;
    }
    return cleaned.slice(0, 255);
}

function normalizeMetadataValue(value) {
    if (value === undefined || value === null) return null;
    const trimmed = String(value).trim();
    if (!trimmed || /^(N\/?A|NONE|NULL|-+|NOT\s+APPLICABLE)$/i.test(trimmed)) {
        return null;
    }
    return trimmed.slice(0, 255);
}

function isMissingDbMetadata(value) {
    if (value === undefined || value === null) return true;
    const normalized = String(value).trim().toUpperCase();
    if (!normalized) return true;
    if (MISSING_DB_VALUES.has(normalized)) return true;
    return /^(-+|NOT\s+APPLICABLE)$/i.test(normalized);
}

function extractField(rawRow, keys) {
    if (!rawRow || typeof rawRow !== 'object') return undefined;
    for (const key of keys) {
        if (rawRow[key] !== undefined && rawRow[key] !== null && String(rawRow[key]).trim() !== '') {
            return rawRow[key];
        }
    }
    return undefined;
}

/**
 * Normalizes and deduplicates raw Excel/JSON serial metadata rows by uppercase serial_number.
 * Ignores blank and N/A values so empty cells never overwrite existing data.
 */
function deduplicateMetadataRows(rawRows) {
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
        const err = new Error('Excel rows are required. Please upload a valid Serial Metadata file.');
        err.statusCode = 400;
        throw err;
    }
    if (rawRows.length > MAX_ROWS_PER_REQUEST) {
        const err = new Error(`Batch exceeds maximum ${MAX_ROWS_PER_REQUEST.toLocaleString()} rows per request.`);
        err.statusCode = 400;
        throw err;
    }

    const dedupedMap = new Map();
    let totalRowsReceived = 0;
    let rowsSkippedMissingSerial = 0;
    let rowsSkippedNoMetadata = 0;

    for (const rawRow of rawRows) {
        if (!rawRow || typeof rawRow !== 'object') continue;
        totalRowsReceived += 1;

        const serialKey = normalizeSerialKey(
            extractField(rawRow, ['serial_number', 'serialNumber', 'SERIAL NUMBER', 'Serial Number', 'SERIAL', 'Serial', 'SN', 'sn'])
        );
        if (!serialKey) {
            rowsSkippedMissingSerial += 1;
            continue;
        }

        const modelKey = normalizeModelKey(
            extractField(rawRow, ['model_number', 'modelNumber', 'MODEL NUMBER', 'Model Number', 'MODEL', 'Model', 'Assembly', 'ASSEMBLY', 'assembly'])
        );
        const revision = normalizeMetadataValue(
            extractField(rawRow, ['revision', 'REVISION', 'Revision', 'REV', 'Rev', 'AssemblyRevision', 'ASSEMBLYREVISION', 'Assembly Revision'])
        );
        const batch_id = normalizeMetadataValue(
            extractField(rawRow, ['batch_id', 'batchId', 'BATCH ID', 'Batch ID', 'BatchID', 'BATCHID', 'BATCH', 'Batch'])
        );
        const family_text = normalizeMetadataValue(
            extractField(rawRow, ['family_text', 'familyText', 'family', 'FAMILY', 'Family', 'Family Text', 'FAMILY TEXT'])
        );

        if (!revision && !batch_id && !family_text) {
            rowsSkippedNoMetadata += 1;
            continue;
        }

        const existing = dedupedMap.get(serialKey);
        if (!existing) {
            dedupedMap.set(serialKey, {
                serial_key: serialKey,
                model_key: modelKey,
                revision,
                batch_id,
                family_text,
            });
        } else {
            dedupedMap.set(serialKey, {
                serial_key: serialKey,
                model_key: modelKey || existing.model_key,
                revision: revision || existing.revision,
                batch_id: batch_id || existing.batch_id,
                family_text: family_text || existing.family_text,
            });
        }
    }

    return {
        entries: Array.from(dedupedMap.values()),
        totalRowsReceived,
        uniqueSerials: dedupedMap.size,
        rowsSkippedMissingSerial,
        rowsSkippedNoMetadata,
    };
}

function dbMissingSqlExpr(col) {
    return `(${col} IS NULL OR TRIM(${col}) = '' OR UPPER(TRIM(${col})) IN ('N/A', 'NA', 'NONE', 'NULL', '-'))`;
}

function buildFieldChangeConditionSql(dbCol, srcCol, onlyFillEmpty) {
    if (onlyFillEmpty) {
        return `(${srcCol} IS NOT NULL AND ${dbMissingSqlExpr(dbCol)})`;
    }
    return `(${srcCol} IS NOT NULL AND TRIM(COALESCE(${dbCol}, '')) IS DISTINCT FROM ${srcCol})`;
}

function buildFieldSetExprSql(dbCol, srcCol, onlyFillEmpty) {
    if (onlyFillEmpty) {
        return `CASE WHEN ${dbCol} IS NULL OR TRIM(${dbCol}) = '' OR UPPER(TRIM(${dbCol})) IN ('N/A', 'NA', 'NONE', 'NULL', '-') THEN COALESCE(${srcCol}, ${dbCol}) ELSE ${dbCol} END`;
    }
    return `COALESCE(${srcCol}, ${dbCol})`;
}

async function runPostgresMetadataImport({ entries, onlyFillEmpty, requireModelMatch, dryRun }) {
    await ensurePutSerialUpperIndex();

    return db.sequelize.transaction(async (transaction) => {
        await db.sequelize.query(
            `CREATE TEMP TABLE tmp_serial_meta (
                serial_key TEXT PRIMARY KEY,
                model_key TEXT,
                revision TEXT,
                batch_id TEXT,
                family_text TEXT
            ) ON COMMIT DROP`,
            { transaction }
        );

        for (let i = 0; i < entries.length; i += UNNEST_CHUNK_SIZE) {
            const chunk = entries.slice(i, i + UNNEST_CHUNK_SIZE);
            const serials = chunk.map((row) => row.serial_key);
            const models = chunk.map((row) => row.model_key);
            const revisions = chunk.map((row) => row.revision);
            const batches = chunk.map((row) => row.batch_id);
            const families = chunk.map((row) => row.family_text);

            await db.sequelize.query(
                `INSERT INTO tmp_serial_meta (serial_key, model_key, revision, batch_id, family_text)
                 SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
                 ON CONFLICT (serial_key) DO UPDATE SET
                   model_key = COALESCE(EXCLUDED.model_key, tmp_serial_meta.model_key),
                   revision = COALESCE(EXCLUDED.revision, tmp_serial_meta.revision),
                   batch_id = COALESCE(EXCLUDED.batch_id, tmp_serial_meta.batch_id),
                   family_text = COALESCE(EXCLUDED.family_text, tmp_serial_meta.family_text)`,
                { bind: [serials, models, revisions, batches, families], transaction }
            );
        }

        await db.sequelize.query('ANALYZE tmp_serial_meta', { transaction });

        const jRevCond = buildFieldChangeConditionSql('j.db_revision', 'j.v_revision', onlyFillEmpty);
        const jBatchCond = buildFieldChangeConditionSql('j.db_batch_id', 'j.v_batch_id', onlyFillEmpty);
        const jFamilyCond = buildFieldChangeConditionSql('j.db_family_text', 'j.v_family_text', onlyFillEmpty);
        const jModelMatchExpr = requireModelMatch
            ? `(j.model_key IS NULL OR UPPER(TRIM(COALESCE(j.db_model, ''))) = j.model_key)`
            : 'TRUE';
        const jModelMismatchExpr = requireModelMatch
            ? `(j.model_key IS NOT NULL AND UPPER(TRIM(COALESCE(j.db_model, ''))) <> j.model_key)`
            : 'FALSE';

        const [summaryRow] = await db.sequelize.query(
            `WITH j AS (
                SELECT
                    v.serial_key,
                    v.model_key,
                    v.revision AS v_revision,
                    v.batch_id AS v_batch_id,
                    v.family_text AS v_family_text,
                    p.id AS put_id,
                    p.model_number AS db_model,
                    p.revision AS db_revision,
                    p.batch_id AS db_batch_id,
                    p.family_text AS db_family_text
                FROM tmp_serial_meta v
                LEFT JOIN "put" p
                  ON UPPER(TRIM(p.serial_number)) = v.serial_key
                OFFSET 0
            )
            SELECT
                COUNT(j.put_id)::integer AS "matchedPutRows",
                COUNT(DISTINCT CASE WHEN j.put_id IS NOT NULL THEN j.serial_key ELSE NULL END)::integer AS "matchedUniqueSerials",
                COUNT(DISTINCT CASE WHEN j.put_id IS NULL THEN j.serial_key ELSE NULL END)::integer AS "notFoundCount",
                COALESCE(SUM(CASE WHEN j.put_id IS NOT NULL AND ${jModelMismatchExpr} THEN 1 ELSE 0 END), 0)::integer AS "modelMismatchRows",
                COALESCE(SUM(CASE WHEN j.put_id IS NOT NULL AND ${jModelMatchExpr} AND (${jRevCond} OR ${jBatchCond} OR ${jFamilyCond}) THEN 1 ELSE 0 END), 0)::integer AS "eligiblePutRows",
                COUNT(DISTINCT CASE WHEN j.put_id IS NOT NULL AND ${jModelMatchExpr} AND (${jRevCond} OR ${jBatchCond} OR ${jFamilyCond}) THEN j.serial_key ELSE NULL END)::integer AS "eligibleUniqueSerials",
                COALESCE(SUM(CASE WHEN j.put_id IS NOT NULL AND ${jModelMatchExpr} AND NOT (${jRevCond} OR ${jBatchCond} OR ${jFamilyCond}) THEN 1 ELSE 0 END), 0)::integer AS "alreadyPopulatedRows",
                COALESCE(SUM(CASE WHEN j.put_id IS NOT NULL AND ${jModelMatchExpr} AND ${jRevCond} THEN 1 ELSE 0 END), 0)::integer AS "revisionFilledCount",
                COALESCE(SUM(CASE WHEN j.put_id IS NOT NULL AND ${jModelMatchExpr} AND ${jBatchCond} THEN 1 ELSE 0 END), 0)::integer AS "batchFilledCount",
                COALESCE(SUM(CASE WHEN j.put_id IS NOT NULL AND ${jModelMatchExpr} AND ${jFamilyCond} THEN 1 ELSE 0 END), 0)::integer AS "familyFilledCount",
                COALESCE((
                    SELECT json_agg(nf)
                    FROM (
                        SELECT serial_key AS "serial_number", model_key AS "excel_model"
                        FROM j
                        WHERE put_id IS NULL
                        ORDER BY serial_key ASC
                        LIMIT 50
                    ) nf
                ), '[]'::json) AS "notFoundSample",
                ${requireModelMatch ? `COALESCE((
                    SELECT json_agg(mm)
                    FROM (
                        SELECT DISTINCT serial_key AS "serial_number", model_key AS "excel_model", db_model AS "db_model"
                        FROM j
                        WHERE put_id IS NOT NULL AND ${jModelMismatchExpr}
                        ORDER BY serial_key ASC
                        LIMIT 50
                    ) mm
                ), '[]'::json)` : `'[]'::json`} AS "mismatchSample"
            FROM j`,
            { type: db.Sequelize.QueryTypes.SELECT, transaction }
        );

        let updatedPutRows = 0;
        if (!dryRun && (summaryRow?.eligiblePutRows || 0) > 0) {
            const revCond = buildFieldChangeConditionSql('p.revision', 'v.revision', onlyFillEmpty);
            const batchCond = buildFieldChangeConditionSql('p.batch_id', 'v.batch_id', onlyFillEmpty);
            const familyCond = buildFieldChangeConditionSql('p.family_text', 'v.family_text', onlyFillEmpty);
            const modelMatchExpr = requireModelMatch
                ? `(v.model_key IS NULL OR UPPER(TRIM(COALESCE(p.model_number, ''))) = v.model_key)`
                : 'TRUE';
            const revSetExpr = buildFieldSetExprSql('p.revision', 'v.revision', onlyFillEmpty);
            const batchSetExpr = buildFieldSetExprSql('p.batch_id', 'v.batch_id', onlyFillEmpty);
            const familySetExpr = buildFieldSetExprSql('p.family_text', 'v.family_text', onlyFillEmpty);

            const [updRow] = await db.sequelize.query(
                `WITH upd AS (
                    UPDATE "put" AS p
                    SET
                      revision = ${revSetExpr},
                      batch_id = ${batchSetExpr},
                      family_text = ${familySetExpr}
                    FROM tmp_serial_meta v
                    WHERE UPPER(TRIM(p.serial_number)) = v.serial_key
                      AND ${modelMatchExpr}
                      AND (${revCond} OR ${batchCond} OR ${familyCond})
                    RETURNING 1
                )
                SELECT COUNT(*)::integer AS "updatedCount" FROM upd`,
                { type: db.Sequelize.QueryTypes.SELECT, transaction }
            );
            updatedPutRows = Number(updRow?.updatedCount ?? summaryRow?.eligiblePutRows ?? 0);
        }

        const parseJsonArray = (val) => {
            if (Array.isArray(val)) return val;
            if (typeof val === 'string') {
                try {
                    const parsed = JSON.parse(val);
                    return Array.isArray(parsed) ? parsed : [];
                } catch {
                    return [];
                }
            }
            return [];
        };

        return {
            matchedPutRows: Number(summaryRow?.matchedPutRows || 0),
            matchedUniqueSerials: Number(summaryRow?.matchedUniqueSerials || 0),
            notFoundCount: Number(summaryRow?.notFoundCount || 0),
            modelMismatchRows: Number(summaryRow?.modelMismatchRows || 0),
            eligiblePutRows: Number(summaryRow?.eligiblePutRows || 0),
            eligibleUniqueSerials: Number(summaryRow?.eligibleUniqueSerials || 0),
            updatedPutRows: dryRun ? 0 : updatedPutRows,
            alreadyPopulatedRows: Number(summaryRow?.alreadyPopulatedRows || 0),
            revisionFilledCount: Number(summaryRow?.revisionFilledCount || 0),
            batchFilledCount: Number(summaryRow?.batchFilledCount || 0),
            familyFilledCount: Number(summaryRow?.familyFilledCount || 0),
            notFoundSample: parseJsonArray(summaryRow?.notFoundSample),
            mismatchSample: parseJsonArray(summaryRow?.mismatchSample),
        };
    });
}

async function saveSerialMetadataImportSummary({
    fileName = 'SerialMetadata.xlsx',
    importedBy = 'ADMIN',
    onlyFillEmpty = true,
    requireModelMatch = true,
    stats = {},
} = {}) {
    if (!db.app_setting) return null;
    const toSafeInt = (n) => Math.max(0, Number.parseInt(n ?? 0, 10) || 0);
    const meta = {
        fileName: String(fileName || 'SerialMetadata.xlsx').slice(0, 200),
        importedAt: new Date().toISOString(),
        importedBy: String(importedBy || 'ADMIN').slice(0, 100),
        onlyFillEmpty: Boolean(onlyFillEmpty),
        requireModelMatch: Boolean(requireModelMatch),
        updatedPutRows: toSafeInt(stats.updatedPutRows),
        eligibleUniqueSerials: toSafeInt(stats.eligibleUniqueSerials),
        revisionFilledCount: toSafeInt(stats.revisionFilledCount),
        batchFilledCount: toSafeInt(stats.batchFilledCount),
        familyFilledCount: toSafeInt(stats.familyFilledCount),
        notFoundCount: toSafeInt(stats.notFoundCount),
        modelMismatchRows: toSafeInt(stats.modelMismatchRows),
    };
    await setAppSetting(SERIAL_METADATA_IMPORT_SETTING_KEY, JSON.stringify(meta), importedBy).catch(() => { });
    return meta;
}

async function importSerialMetadataBatch({
    rows,
    onlyFillEmpty = true,
    requireModelMatch = false,
    dryRun = false,
    fileName = 'SerialMetadata.xlsx',
    importedBy = 'ADMIN',
    persistSummary = true,
} = {}) {
    const parsed = deduplicateMetadataRows(rows);
    if (parsed.entries.length === 0) {
        return {
            dryRun: Boolean(dryRun),
            onlyFillEmpty: Boolean(onlyFillEmpty),
            requireModelMatch: Boolean(requireModelMatch),
            totalRowsReceived: parsed.totalRowsReceived,
            uniqueSerials: 0,
            rowsSkippedMissingSerial: parsed.rowsSkippedMissingSerial,
            rowsSkippedNoMetadata: parsed.rowsSkippedNoMetadata,
            matchedPutRows: 0,
            matchedUniqueSerials: 0,
            notFoundCount: 0,
            modelMismatchRows: 0,
            eligiblePutRows: 0,
            eligibleUniqueSerials: 0,
            updatedPutRows: 0,
            alreadyPopulatedRows: 0,
            revisionFilledCount: 0,
            batchFilledCount: 0,
            familyFilledCount: 0,
            notFoundSample: [],
            mismatchSample: [],
        };
    }

    const dbResult = await runPostgresMetadataImport({
        entries: parsed.entries,
        onlyFillEmpty: Boolean(onlyFillEmpty),
        requireModelMatch: Boolean(requireModelMatch),
        dryRun: Boolean(dryRun),
    });

    const result = {
        dryRun: Boolean(dryRun),
        onlyFillEmpty: Boolean(onlyFillEmpty),
        requireModelMatch: Boolean(requireModelMatch),
        totalRowsReceived: parsed.totalRowsReceived,
        uniqueSerials: parsed.uniqueSerials,
        rowsSkippedMissingSerial: parsed.rowsSkippedMissingSerial,
        rowsSkippedNoMetadata: parsed.rowsSkippedNoMetadata,
        ...dbResult,
    };

    if (!dryRun && persistSummary && db.app_setting) {
        await saveSerialMetadataImportSummary({
            fileName,
            importedBy,
            onlyFillEmpty,
            requireModelMatch,
            stats: result,
        });
    }

    return result;
}

async function getSerialMetadataImportSummary() {
    const [totalPuts, missingMetaRows, setting] = await Promise.all([
        db.put.count().catch(() => 0),
        db.put
            .count({
                where: db.sequelize.literal(
                    `${dbMissingSqlExpr('revision')} OR ${dbMissingSqlExpr('batch_id')} OR ${dbMissingSqlExpr('family_text')}`
                ),
            })
            .catch(() => 0),
        getAppSetting(SERIAL_METADATA_IMPORT_SETTING_KEY).catch(() => null),
    ]);

    let lastImport = null;
    if (setting?.value) {
        try {
            lastImport = JSON.parse(setting.value);
        } catch {
            lastImport = null;
        }
    }

    return {
        totalPuts: Number(totalPuts || 0),
        missingMetadataRows: Number(missingMetaRows || 0),
        lastImport,
    };
}

async function getMissingSerialMetadataRows() {
    if (!db.put) return [];
    const rows = await db.put.findAll({
        attributes: [
            'serial_number',
            'model_number',
            'pick_status',
            'revision',
            'batch_id',
            'family_text',
            'scanned_at',
        ],
        where: db.sequelize.literal(
            `${dbMissingSqlExpr('revision')} OR ${dbMissingSqlExpr('batch_id')} OR ${dbMissingSqlExpr('family_text')}`
        ),
        order: [['scanned_at', 'DESC'], ['id', 'DESC']],
        raw: true,
    });
    return Array.isArray(rows) ? rows : [];
}

module.exports = {
    SERIAL_METADATA_IMPORT_SETTING_KEY,
    MAX_ROWS_PER_REQUEST,
    normalizeSerialKey,
    normalizeModelKey,
    normalizeMetadataValue,
    isMissingDbMetadata,
    deduplicateMetadataRows,
    importSerialMetadataBatch,
    getSerialMetadataImportSummary,
    getMissingSerialMetadataRows,
    saveSerialMetadataImportSummary,
};
