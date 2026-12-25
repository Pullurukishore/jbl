const express = require("express");
const router = express.Router();
const { getAllCounts, getHoldSyncStatus, syncHoldExcel } = require("../controllers/dashboard");

router.post('/get-all-counts', getAllCounts);
router.get('/hold-sync-status', getHoldSyncStatus);
router.post('/sync-hold-excel', syncHoldExcel);

module.exports = router;