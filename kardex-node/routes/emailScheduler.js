const express = require('express');
const router = express.Router();
const { authorize } = require('../middleware/auth');
const {
    getConfig,
    updateConfig,
    previewReport,
    sendNow,
    testConnection
} = require('../controllers/emailScheduler');

router.use(authorize('ADMIN'));

router.get('/config', getConfig);
router.put('/config', updateConfig);
router.post('/preview/:reportId', previewReport);
router.post('/send/:reportId', sendNow);
router.post('/test-connection', testConnection);

module.exports = router;
