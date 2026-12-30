// Robust Polyfill for Node 22/24+ where SlowBuffer was removed (required for buffer-equal-constant-time / jsonwebtoken)
const buffer = require('buffer');
if (!buffer.SlowBuffer) {
  function SlowBuffer(size) {
    return Buffer.allocUnsafeSlow ? Buffer.allocUnsafeSlow(size) : Buffer.allocUnsafe(size);
  }
  SlowBuffer.prototype = Object.create(Buffer.prototype);
  buffer.SlowBuffer = SlowBuffer;
}

// Global crash protection against unhandled database/network promise rejections
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Database/Async Rejection:', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err?.message || err);
});

const express = require('express');
const zip = require('express-easy-zip');
const dotenv = require('dotenv');
const colors = require('colors');
const compression = require('compression');
// const helmet = require('helmet');
const cors = require('cors');
const cookieParser = require('cookie-parser');
//Load env variables from our custom path
dotenv.config({ path: './config/config.env' });

const helmet = require('helmet');
//Middlewares
const errorHandler = require('./middleware/error');
const { authMiddleware } = require('./middleware/auth');

//Routes files


const putRoutes = require('./routes/put');
const pickRoutes = require('./routes/pick');
const logRoutes = require('./routes/log');
const dashboardRoutes = require('./routes/dashboard');
const userRoutes = require('./routes/user');
const fileRoutes = require('./routes/file');
const authRoutes = require('./routes/auth');
const huRoutes = require('./routes/hu');
const materialRoutes = require('./routes/material');
const reportRoutes = require('./routes/report');
const emailSchedulerRoutes = require('./routes/emailScheduler');

// Automated Daily Database Backup Scheduler (20-day retention)
require('./scheduler/db_backup');
// Automated Monthly Log Archive Scheduler (keeps last 6 months hot in "log")
require('./scheduler/log_archive');
// Automated Daily Old File Cleanup Scheduler (removes physical PUT/PICK/old PO files > 30 days, preserves DB rows & latest PO)
require('./scheduler/file_cleanup');

//Request logger
const morgan = require('morgan');

const app = express();
app.use(zip());
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((o) => o.trim())
  : ['http://localhost:4200', 'http://localhost:3000'];

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow non-browser requests (e.g. mobile apps, internal tools, curl)
      if (!origin) {
        return callback(null, true);
      }
      if (allowedOrigins.includes('*') || allowedOrigins.includes(origin) || process.env.NODE_ENV !== 'production') {
        return callback(null, true);
      }
      return callback(new Error('Blocked by CORS policy'));
    },
    exposedHeaders: ['File-Name'],
    credentials: true,
  })
);
//Body parser - 25mb safe limit to protect against memory exhaustion DoS
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ limit: '25mb', extended: true }));

app.use(express.static('public'));

app.use(
  compression({
    filter: (req, res) => {
      if (req.headers['x-no-compression'] || res.getHeader('X-No-Compression')) {
        return false;
      }
      const contentType = String(res.getHeader('Content-Type') || '');
      if (contentType.includes('spreadsheetml') || contentType.includes('zip')) {
        return false;
      }
      return compression.filter(req, res);
    },
  })
); //Compress non-binary routes
app.use(
  helmet.contentSecurityPolicy({
    directives: {
      defaultSrc: ["'self'"],

    },
  })
)
app.use(
  helmet({
    referrerPolicy: { policy: "no-referrer" },
  })
);
app.use(helmet())
app.use(helmet.hidePoweredBy({ setTo: '""' }));
app.use(helmet.frameguard());
app.use(helmet.hsts());
app.use(helmet.ieNoOpen());
app.use(helmet.noSniff());
app.use(helmet.permittedCrossDomainPolicies());
app.use(helmet.referrerPolicy());
app.use(helmet.xssFilter());


app.use(function (req, res, next) {
  res.header("Access-Control-Allow-Methods", "POST,GET,PUT,DELETE,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
  res.header("X-XSS-Protection", "1; mode=block");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");

  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }

  if (['POST', 'GET', 'PUT', 'DELETE'].includes(req.method)) {
    next();
  } else {
    res.status(405).send(`${req.method} Method Not Allowed`);
  }
});




//Cookie parser
app.use(cookieParser());

if (process.env.NODE_ENV === 'development') {
  app.use(morgan('dev'));
}

app.use(authMiddleware);
app.use('/uploads', express.static('./uploads'));
app.use('/api/put', putRoutes);
app.use('/api/pick', pickRoutes);
app.use('/api/log', logRoutes);
app.use('/api/user', userRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/file', fileRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/hu', huRoutes);
app.use('/api/material', materialRoutes);
app.use('/api/report', reportRoutes);
app.use('/api/email-scheduler', emailSchedulerRoutes);



//Error Handler
app.use(errorHandler);


const db = require('./models');
const { seedDefaultAppSettings } = require('./utils/appSettings');
const { startHoldExcelSyncScheduler } = require('./scheduler/hold_excel_sync');
const { startEmailReportScheduler } = require('./scheduler/email_report');
const { ensureKanbanTransactionsBackfilled } = require('./utils/kanbanTransaction');

/**
 * Adds newly introduced columns to existing PostgreSQL tables before
 * `sequelize.sync()` executes index creation statements referencing them.
 * Queries `information_schema.columns` once so restarts only run ALTER TABLE
 * when a column is actually missing (avoiding unnecessary ACCESS EXCLUSIVE locks).
 */
async function ensurePostgresColumns() {
  if (db.sequelize.getDialect() !== 'postgres') return;

  const columnChecks = [
    ['user', 'token_version', 'ALTER TABLE IF EXISTS "user" ADD COLUMN IF NOT EXISTS "token_version" INTEGER DEFAULT 1;'],
    ['user', 'is_active', 'ALTER TABLE IF EXISTS "user" ADD COLUMN IF NOT EXISTS "is_active" BOOLEAN DEFAULT TRUE;'],
    ['put', 'compartment_id', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "compartment_id" INTEGER;'],
    ['put', 'handling_unit_id', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "handling_unit_id" INTEGER;'],
    ['put', 'pick_id', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "pick_id" INTEGER;'],
    ['put', 'text_file_id', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "text_file_id" INTEGER;'],
    ['put', 'po_file_id', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "po_file_id" INTEGER;'],
    ['put', 'birth_date', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "birth_date" TIMESTAMP WITH TIME ZONE;'],
    ['put', 'revision', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "revision" VARCHAR(255);'],
    ['put', 'batch_id', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "batch_id" VARCHAR(255);'],
    ['put', 'family_text', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "family_text" VARCHAR(255);'],
    ['put', 'hold_reason', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "hold_reason" TEXT;'],
    ['put', 'hold_source', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "hold_source" VARCHAR(50);'],
    ['put', 'hold_excel_status', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "hold_excel_status" VARCHAR(100);'],
    ['put', 'hold_type', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "hold_type" VARCHAR(100);'],
    ['put', 'hold_file_name', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "hold_file_name" VARCHAR(255);'],
    ['put', 'hold_updated_at', 'ALTER TABLE IF EXISTS "put" ADD COLUMN IF NOT EXISTS "hold_updated_at" TIMESTAMP WITH TIME ZONE;'],
    ['pick', 'text_file_id', 'ALTER TABLE IF EXISTS "pick" ADD COLUMN IF NOT EXISTS "text_file_id" INTEGER;'],
    ['compartment', 'handling_unit_id', 'ALTER TABLE IF EXISTS "compartment" ADD COLUMN IF NOT EXISTS "handling_unit_id" INTEGER;'],
    ['handling_unit', 'bin_type_id', 'ALTER TABLE IF EXISTS "handling_unit" ADD COLUMN IF NOT EXISTS "bin_type_id" INTEGER;'],
    ['bin_type', 'max_bin_count', 'ALTER TABLE IF EXISTS "bin_type" ADD COLUMN IF NOT EXISTS "max_bin_count" INTEGER DEFAULT NULL;'],
    ['handling_unit', 'put_order_seq', 'ALTER TABLE IF EXISTS "handling_unit" ADD COLUMN IF NOT EXISTS "put_order_seq" INTEGER DEFAULT 0;'],
    ['handling_unit', 'vlm_name', 'ALTER TABLE IF EXISTS "handling_unit" ADD COLUMN IF NOT EXISTS "vlm_name" VARCHAR(255);'],
    ['handling_unit', 'location_code', 'ALTER TABLE IF EXISTS "handling_unit" ADD COLUMN IF NOT EXISTS "location_code" VARCHAR(255);'],
    ['handling_unit', 'location_updated_at', 'ALTER TABLE IF EXISTS "handling_unit" ADD COLUMN IF NOT EXISTS "location_updated_at" TIMESTAMP WITH TIME ZONE;'],
    ['handling_unit', 'location_updated_by', 'ALTER TABLE IF EXISTS "handling_unit" ADD COLUMN IF NOT EXISTS "location_updated_by" VARCHAR(255);'],
    ['log', 'put_id', 'ALTER TABLE IF EXISTS "log" ADD COLUMN IF NOT EXISTS "put_id" INTEGER;'],
    ['log', 'pick_id', 'ALTER TABLE IF EXISTS "log" ADD COLUMN IF NOT EXISTS "pick_id" INTEGER;'],
    ['log', 'hu_id', 'ALTER TABLE IF EXISTS "log" ADD COLUMN IF NOT EXISTS "hu_id" VARCHAR(255);'],
    ['log', 'compartment_number', 'ALTER TABLE IF EXISTS "log" ADD COLUMN IF NOT EXISTS "compartment_number" INTEGER;'],
    ['bin_lock', 'locked_by_user_id', 'ALTER TABLE IF EXISTS "bin_lock" ADD COLUMN IF NOT EXISTS "locked_by_user_id" VARCHAR(255);'],
    ['bin_lock', 'locked_by_name', 'ALTER TABLE IF EXISTS "bin_lock" ADD COLUMN IF NOT EXISTS "locked_by_name" VARCHAR(255);'],
    ['bin_lock', 'model_number', 'ALTER TABLE IF EXISTS "bin_lock" ADD COLUMN IF NOT EXISTS "model_number" VARCHAR(255);'],
    ['bin_lock', 'lock_mode', 'ALTER TABLE IF EXISTS "bin_lock" ADD COLUMN IF NOT EXISTS "lock_mode" VARCHAR(255) NOT NULL DEFAULT \'layout\';'],
    ['kanban_transaction', 'revision', 'ALTER TABLE IF EXISTS "kanban_transaction" ADD COLUMN IF NOT EXISTS "revision" VARCHAR(255);'],
    ['kanban_transaction', 'batch_id', 'ALTER TABLE IF EXISTS "kanban_transaction" ADD COLUMN IF NOT EXISTS "batch_id" VARCHAR(255);'],
    ['kanban_transaction', 'family_text', 'ALTER TABLE IF EXISTS "kanban_transaction" ADD COLUMN IF NOT EXISTS "family_text" VARCHAR(255);'],
    ['kanban_transaction', 'hu_id', 'ALTER TABLE IF EXISTS "kanban_transaction" ADD COLUMN IF NOT EXISTS "hu_id" VARCHAR(255);'],
    ['kanban_transaction', 'compartment_number', 'ALTER TABLE IF EXISTS "kanban_transaction" ADD COLUMN IF NOT EXISTS "compartment_number" INTEGER;'],
    ['kanban_transaction', 'source_flow', 'ALTER TABLE IF EXISTS "kanban_transaction" ADD COLUMN IF NOT EXISTS "source_flow" VARCHAR(50);'],
    ['kanban_transaction', 'legacy_key', 'ALTER TABLE IF EXISTS "kanban_transaction" ADD COLUMN IF NOT EXISTS "legacy_key" VARCHAR(120);'],
  ];

  let existingColsByTable = null;
  try {
    const rows = await db.sequelize.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'",
      { type: db.Sequelize.QueryTypes.SELECT }
    );
    existingColsByTable = new Map();
    for (const r of rows) {
      if (!existingColsByTable.has(r.table_name)) {
        existingColsByTable.set(r.table_name, new Set());
      }
      existingColsByTable.get(r.table_name).add(r.column_name);
    }
  } catch {
    existingColsByTable = null;
  }

  for (const [tableName, colName, sql] of columnChecks) {
    if (existingColsByTable) {
      const tableCols = existingColsByTable.get(tableName);
      if (!tableCols || tableCols.has(colName)) {
        continue;
      }
    }
    await db.sequelize.query(sql).catch((err) => {
      console.warn(`[DB COLUMN] Failed adding ${tableName}.${colName}: ${err?.message || err}`);
    });
  }
}

async function ensurePostgresIndexes() {
  if (db.sequelize.getDialect() !== 'postgres') return;

  let existingIndexes = null;
  let appSettingValType = null;
  let hasPgTrgm = false;
  try {
    const [idxRows, appSettingCol, extRows] = await Promise.all([
      db.sequelize.query(
        "SELECT indexname FROM pg_indexes WHERE schemaname = 'public'",
        { type: db.Sequelize.QueryTypes.SELECT }
      ),
      db.sequelize.query(
        "SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'app_setting' AND column_name = 'value'",
        { type: db.Sequelize.QueryTypes.SELECT }
      ),
      db.sequelize.query(
        "SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'",
        { type: db.Sequelize.QueryTypes.SELECT }
      ),
    ]);
    existingIndexes = new Set(idxRows.map((r) => r.indexname));
    appSettingValType = appSettingCol?.[0]?.data_type || null;
    hasPgTrgm = Array.isArray(extRows) && extRows.length > 0;
  } catch {
    existingIndexes = null;
  }

  if (!hasPgTrgm) {
    try {
      await db.sequelize.query('CREATE EXTENSION IF NOT EXISTS pg_trgm;');
      const extRows = await db.sequelize.query(
        "SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'",
        { type: db.Sequelize.QueryTypes.SELECT }
      );
      hasPgTrgm = Array.isArray(extRows) && extRows.length > 0;
    } catch (err) {
      hasPgTrgm = false;
      console.warn(`[DB INDEX] pg_trgm extension unavailable (trigram search indexes will be skipped): ${err?.message || err}`);
    }
  }

  const legacyDrops = [
    ['idx_put_serial', 'DROP INDEX IF EXISTS idx_put_serial;'],
    ['idx_put_model', 'DROP INDEX IF EXISTS idx_put_model;'],
    ['idx_put_status_scanned', 'DROP INDEX IF EXISTS idx_put_status_scanned;'],
    ['idx_put_hu_id', 'DROP INDEX IF EXISTS idx_put_hu_id;'],
    ['idx_put_comp_id', 'DROP INDEX IF EXISTS idx_put_comp_id;'],
  ];
  for (const [idxName, sql] of legacyDrops) {
    if (existingIndexes && !existingIndexes.has(idxName)) continue;
    await db.sequelize.query(sql).catch((err) => {
      console.warn(`[DB INDEX] Failed dropping legacy index ${idxName}: ${err?.message || err}`);
    });
  }

  const indexStatements = [
    ['idx_put_serial_number', 'CREATE INDEX IF NOT EXISTS idx_put_serial_number ON "put" (serial_number);'],
    ['idx_put_serial_upper_trim', 'CREATE INDEX IF NOT EXISTS idx_put_serial_upper_trim ON "put" (UPPER(TRIM(serial_number)));'],
    ['idx_put_serial_scanned_at', 'CREATE INDEX IF NOT EXISTS idx_put_serial_scanned_at ON "put" (serial_number, scanned_at);'],
    ['idx_put_batch_id_upper_trim', 'CREATE INDEX IF NOT EXISTS idx_put_batch_id_upper_trim ON "put" (UPPER(TRIM(batch_id))) WHERE batch_id IS NOT NULL;'],
    ['idx_put_model_number', 'CREATE INDEX IF NOT EXISTS idx_put_model_number ON "put" (model_number);'],
    ['idx_put_pick_status', 'CREATE INDEX IF NOT EXISTS idx_put_pick_status ON "put" (pick_status);'],
    ['idx_put_scanned_at', 'CREATE INDEX IF NOT EXISTS idx_put_scanned_at ON "put" (scanned_at);'],
    ['idx_put_birth_date', 'CREATE INDEX IF NOT EXISTS idx_put_birth_date ON "put" (birth_date);'],
    ['idx_put_pick_status_scanned_at', 'CREATE INDEX IF NOT EXISTS idx_put_pick_status_scanned_at ON "put" (pick_status, scanned_at);'],
    ['idx_put_model_status', 'CREATE INDEX IF NOT EXISTS idx_put_model_status ON "put" (model_number, pick_status);'],
    ['idx_put_model_unpicked_birth', 'CREATE INDEX IF NOT EXISTS idx_put_model_unpicked_birth ON "put" (model_number, birth_date ASC) WHERE pick_id IS NULL;'],
    ['idx_put_handling_unit_id', 'CREATE INDEX IF NOT EXISTS idx_put_handling_unit_id ON "put" (handling_unit_id);'],
    ['idx_put_compartment_id', 'CREATE INDEX IF NOT EXISTS idx_put_compartment_id ON "put" (compartment_id);'],
    ['idx_put_pick_id', 'CREATE INDEX IF NOT EXISTS idx_put_pick_id ON "put" (pick_id);'],
    ['idx_pick_scanned_at', 'CREATE INDEX IF NOT EXISTS idx_pick_scanned_at ON "pick" (scanned_at);'],
    ['idx_pick_model_number', 'CREATE INDEX IF NOT EXISTS idx_pick_model_number ON "pick" (model_number);'],
    ['idx_files_name_pattern', 'CREATE INDEX IF NOT EXISTS idx_files_name_pattern ON "files" (name varchar_pattern_ops);'],
    ['idx_comp_hu_id', 'CREATE INDEX IF NOT EXISTS idx_comp_hu_id ON "compartment" (handling_unit_id);'],
    ['idx_comp_serial', 'CREATE INDEX IF NOT EXISTS idx_comp_serial ON "compartment" (serial_number);'],
    ['idx_comp_serial_upper_trim', 'CREATE INDEX IF NOT EXISTS idx_comp_serial_upper_trim ON "compartment" (UPPER(TRIM(serial_number))) WHERE serial_number IS NOT NULL;'],
    ['idx_hu_huid', 'CREATE INDEX IF NOT EXISTS idx_hu_huid ON "handling_unit" (hu_id);'],
    ['idx_hu_bin_type_id', 'CREATE INDEX IF NOT EXISTS idx_hu_bin_type_id ON "handling_unit" (bin_type_id);'],
    ['idx_hu_vlm_name', 'CREATE INDEX IF NOT EXISTS idx_hu_vlm_name ON "handling_unit" (vlm_name);'],
    ['idx_hu_storage_status', 'CREATE INDEX IF NOT EXISTS idx_hu_storage_status ON "handling_unit" (storage_status, hu_status);'],
    ['idx_bin_lock_expires_at', 'CREATE INDEX IF NOT EXISTS idx_bin_lock_expires_at ON "bin_lock" (expires_at);'],
    ['idx_bin_lock_locked_by_id', 'CREATE INDEX IF NOT EXISTS idx_bin_lock_locked_by_id ON "bin_lock" (locked_by_id);'],
    ['idx_user_session_sid', 'CREATE INDEX IF NOT EXISTS idx_user_session_sid ON "user_session" (sid);'],
    ['idx_user_session_user_id', 'CREATE INDEX IF NOT EXISTS idx_user_session_user_id ON "user_session" (user_id);'],
    ['idx_user_session_expires_at', 'CREATE INDEX IF NOT EXISTS idx_user_session_expires_at ON "user_session" (expires_at);'],
    ['idx_log_entity_number', 'CREATE INDEX IF NOT EXISTS idx_log_entity_number ON "log" (entity_number);'],
    ['idx_log_date_time', 'CREATE INDEX IF NOT EXISTS idx_log_date_time ON "log" (log_date_time);'],
    ['idx_log_type_status_time', 'CREATE INDEX IF NOT EXISTS idx_log_type_status_time ON "log" (log_type, status, log_date_time);'],
    ['idx_log_put_summary', 'CREATE INDEX IF NOT EXISTS idx_log_put_summary ON "log" (status, activity, log_date_time, process_id) WHERE log_type = \'PUT_PROCESS\';'],
    ['idx_log_failed_time', 'CREATE INDEX IF NOT EXISTS idx_log_failed_time ON "log" (log_date_time DESC, id DESC) WHERE status = \'FAILED\';'],
    ['idx_log_succ_entity_type_time', 'CREATE INDEX IF NOT EXISTS idx_log_succ_entity_type_time ON "log" (entity_number, log_type, log_date_time) WHERE status = \'SUCCESS\' AND activity IN (\'CHECKING_AVAILABILITY\', \'FILE_GENERATED\');'],
    ['idx_log_process_id', 'CREATE INDEX IF NOT EXISTS idx_log_process_id ON "log" (process_id);'],
    ['idx_log_put_id', 'CREATE INDEX IF NOT EXISTS idx_log_put_id ON "log" (put_id);'],
    ['idx_log_pick_id', 'CREATE INDEX IF NOT EXISTS idx_log_pick_id ON "log" (pick_id);'],
    ['idx_log_hu_id', 'CREATE INDEX IF NOT EXISTS idx_log_hu_id ON "log" (hu_id);'],
    ['idx_hold_serial_sn', 'CREATE INDEX IF NOT EXISTS idx_hold_serial_sn ON "hold_serial" (serial_number);'],
    ['idx_hold_serial_is_hold', 'CREATE INDEX IF NOT EXISTS idx_hold_serial_is_hold ON "hold_serial" (is_hold);'],
    ['idx_kt_event_at', 'CREATE INDEX IF NOT EXISTS idx_kt_event_at ON "kanban_transaction" (event_at);'],
    ['idx_kt_event_type_at', 'CREATE INDEX IF NOT EXISTS idx_kt_event_type_at ON "kanban_transaction" (event_type, event_at);'],
    ['idx_kt_model_event_at', 'CREATE INDEX IF NOT EXISTS idx_kt_model_event_at ON "kanban_transaction" (model_number, event_at);'],
    ['idx_kt_serial_number', 'CREATE INDEX IF NOT EXISTS idx_kt_serial_number ON "kanban_transaction" (serial_number);'],
    ['idx_kt_put_id', 'CREATE INDEX IF NOT EXISTS idx_kt_put_id ON "kanban_transaction" (put_id);'],
    ['idx_kt_pick_id', 'CREATE INDEX IF NOT EXISTS idx_kt_pick_id ON "kanban_transaction" (pick_id);'],
    ['idx_kt_hu_id', 'CREATE INDEX IF NOT EXISTS idx_kt_hu_id ON "kanban_transaction" (hu_id);'],
    ['idx_kt_legacy_key', 'CREATE UNIQUE INDEX IF NOT EXISTS idx_kt_legacy_key ON "kanban_transaction" (legacy_key);'],
  ];

  if (hasPgTrgm) {
    indexStatements.push(
      ['idx_put_serial_trgm', 'CREATE INDEX IF NOT EXISTS idx_put_serial_trgm ON "put" USING gin (serial_number gin_trgm_ops);'],
      ['idx_put_model_trgm', 'CREATE INDEX IF NOT EXISTS idx_put_model_trgm ON "put" USING gin (model_number gin_trgm_ops);'],
      ['idx_put_batch_trgm', 'CREATE INDEX IF NOT EXISTS idx_put_batch_trgm ON "put" USING gin (batch_id gin_trgm_ops);'],
      ['idx_log_entity_trgm', 'CREATE INDEX IF NOT EXISTS idx_log_entity_trgm ON "log" USING gin (entity_number gin_trgm_ops);'],
      ['idx_log_hu_trgm', 'CREATE INDEX IF NOT EXISTS idx_log_hu_trgm ON "log" USING gin (hu_id gin_trgm_ops);'],
      ['idx_hu_huid_trgm', 'CREATE INDEX IF NOT EXISTS idx_hu_huid_trgm ON "handling_unit" USING gin (hu_id gin_trgm_ops);']
    );
  }

  for (const [idxName, sql] of indexStatements) {
    if (existingIndexes && existingIndexes.has(idxName)) continue;
    await db.sequelize.query(sql).catch((err) => {
      console.warn(`[DB INDEX] Failed creating index ${idxName}: ${err?.message || err}`);
    });
  }

  if (!appSettingValType || appSettingValType !== 'text') {
    await db.sequelize.query('ALTER TABLE "app_setting" ALTER COLUMN "value" TYPE TEXT;').catch((err) => {
      console.warn(`[DB COLUMN] Failed altering app_setting.value to TEXT: ${err?.message || err}`);
    });
  }
}

async function startServerWithDbRetry() {
  const maxRetries = 10;
  let attempt = 0;
  let connected = false;

  while (attempt < maxRetries && !connected) {
    try {
      attempt++;
      await db.sequelize.authenticate();
      await ensurePostgresColumns();
      await db.sequelize.sync();
      connected = true;
      console.log('Database connection and table schema synchronization successful.'.green);
    } catch (dbErr) {
      const errDetail =
        dbErr?.message ||
        (Array.isArray(dbErr?.errors) ? dbErr.errors.map((e) => e?.message || String(e)).join('; ') : '') ||
        dbErr?.code ||
        String(dbErr);
      console.error(`[DB] Connection attempt ${attempt}/${maxRetries} failed: ${errDetail}`.yellow);
      if (attempt < maxRetries) {
        console.log('[DB] Retrying connection in 3 seconds...'.gray);
        await new Promise((res) => setTimeout(res, 3000));
      } else {
        console.error('[DB FATAL] Could not connect to PostgreSQL after multiple attempts. Exiting to trigger auto-recovery.'.red.bold);
        process.exit(1);
      }
    }
  }

  try {
    await ensurePostgresIndexes();
    await seedDefaultAppSettings();
    startHoldExcelSyncScheduler();
    startEmailReportScheduler();
  } catch (e) {
    console.warn('Auto column/index sync warning:', e.message);
  }

  const PORT = process.env.PORT || 5000;
  const server = app.listen(PORT, () => {
    console.log(`Server running in ${process.env.NODE_ENV} mode on port ${PORT}`.yellow.bold);
    void ensureKanbanTransactionsBackfilled().catch((bfErr) => {
      console.warn('Kanban transaction backfill warning:', bfErr.message);
    });
  });
  // Allow long-running streaming exports (10L+ rows) up to 30 minutes
  server.requestTimeout = 30 * 60 * 1000;
  server.timeout = 30 * 60 * 1000;

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use by another process. Please stop the existing instance or update PORT in config.env.`.red.bold);
      process.exit(1);
    } else {
      console.error('Server listen error:', err);
    }
  });
}

startServerWithDbRetry();
