const express = require("express");
const router = express.Router();
const {
    createLog,
    updateLog,
    deleteLog,
    getLog,
    getAll,
    getLastLogsByType,
    getLogsByForPart,
    getByPickId,
    getByPutId,
    getChartData,
    getInvalidScans,
    createInvalidScansExportSession,
    downloadInvalidScansExportSession,
    streamInvalidScansExport,
} = require("../controllers/log");
const { authorize } = require("../middleware/auth");

router.get('/invalid-scans', getInvalidScans);
router.post('/invalid-scans/export-session', createInvalidScansExportSession);
router.get('/invalid-scans/download/:downloadId', downloadInvalidScansExportSession);
router.post('/invalid-scans/stream', streamInvalidScansExport);

router.post('/create', authorize('ADMIN'), createLog);
router.put('/update/:id', authorize('ADMIN'), updateLog);
router.delete('/delete/:id', authorize('ADMIN'), deleteLog);
router.get('/get/:id', getLog);
router.post('/get-all', getAll);
router.post('/get-latest-by-type', getLastLogsByType);
router.post('/get-all-for-part', getLogsByForPart);
router.post('/get-by-pick-id', getByPickId);
router.post('/get-by-put-id', getByPutId);
router.post('/get-chart-data', getChartData);

module.exports = router;
