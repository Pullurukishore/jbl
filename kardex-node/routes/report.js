const express = require('express');
const router = express.Router();
const {
    getAgingStats,
    getAgingOperators,
    getAgingBins,
    getSerialAgingList,
    getKanbanAgingList,
    getAgingExportData,
    createAgingExportSession,
    downloadAgingExportSession,
    streamAgingExport,
    getSerialAuditDetails
} = require('../controllers/report');
const {
    getHourlyFamilies,
    getHourlyKanbanSummary,
    getHourlyKanbanDrilldown,
    createHourlyExportSession,
    downloadHourlyExportSession,
    streamHourlyExport
} = require('../controllers/hourlyReport');

// Aging Dashboard Metrics & Bucket Statistics
router.get('/aging/stats', getAgingStats);
router.get('/aging/operators', getAgingOperators);
router.get('/aging/bins', getAgingBins);

// Serial Number Aging Grid
router.post('/aging/serial', getSerialAgingList);

// Kanban In Aging Check Grid
router.post('/aging/kanban', getKanbanAgingList);

// Excel Export Data Extraction (Standard <= 15,000)
router.post('/aging/export', getAgingExportData);

// High-Volume Stream Export (10,000 to 10 Lakhs+ records, XLSX or CSV)
router.post('/aging/stream', streamAgingExport);

// Two-Step Native Disk-Streamed Export (Zero Browser RAM Buffering for 10L+ rows)
router.post('/aging/export-session', createAgingExportSession);
router.get('/aging/download/:downloadId', downloadAgingExportSession);

// Single Serial Number Complete Audit & Aging Details
router.get('/serial-audit/:serialNumber', getSerialAuditDetails);

// Hourly Kanban IN / OUT / RTN Analytics, Drilldown & Scalable Streams
router.get('/hourly/families', getHourlyFamilies);
router.post('/hourly/summary', getHourlyKanbanSummary);
router.post('/hourly/drilldown', getHourlyKanbanDrilldown);
router.post('/hourly/stream', streamHourlyExport);
router.post('/hourly/export-session', createHourlyExportSession);
router.get('/hourly/download/:downloadId', downloadHourlyExportSession);

module.exports = router;
