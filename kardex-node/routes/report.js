const express = require('express');
const router = express.Router();
const {
    getAgingStats,
    getAgingOperators,
    getSerialAgingList,
    getKanbanAgingList,
    getAgingExportData,
    streamAgingExport,
    getSerialAuditDetails
} = require('../controllers/report');

// Aging Dashboard Metrics & Bucket Statistics
router.get('/aging/stats', getAgingStats);
router.get('/aging/operators', getAgingOperators);

// Serial Number Aging Grid
router.post('/aging/serial', getSerialAgingList);

// Kanban In Aging Check Grid
router.post('/aging/kanban', getKanbanAgingList);

// Excel Export Data Extraction (Standard <= 15,000)
router.post('/aging/export', getAgingExportData);

// High-Volume Stream Export (10,000 to 500,000+ records)
router.post('/aging/stream', streamAgingExport);

// Single Serial Number Complete Audit & Aging Details
router.get('/serial-audit/:serialNumber', getSerialAuditDetails);

module.exports = router;
