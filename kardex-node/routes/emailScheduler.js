const express = require('express');
const router = express.Router();
const { authorize } = require('../middleware/auth');
const {
    getConfig,
    updateConfig,
    previewReport,
    sendNow,
    testConnection,
    downloadExportFile
} = require('../controllers/emailScheduler');

// Public HMAC-signed download route for large Excel reports (>15 MB)
router.get('/download/:fileName', downloadExportFile);

router.use(authorize('ADMIN'));

router.get('/config', getConfig);
router.put('/config', updateConfig);
router.post('/preview/:reportId', previewReport);
router.post('/send/:reportId', sendNow);
router.post('/test-connection', testConnection);

module.exports = router;
