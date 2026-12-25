const express = require("express");
const router = express.Router();
const { createPut, updatePut, deletePut, getPut, getAll, findByModelAndQty, searchAll, getUndownloadedPuts, downloadFile, importSerialMetadata, getImportMetadataSummary, exportMissingMetadataSerials } = require("../controllers/put");
const { requireAccess, authorize } = require("../middleware/auth");

router.get('/create/:serialNumber', requireAccess('PUT'), createPut);
router.put('/update/:id', requireAccess('PUT'), updatePut);
router.delete('/delete/:id', requireAccess('PUT'), deletePut);
router.get('/get/:id', getPut);
router.get('/get-all', getAll);
router.post('/search-all', searchAll);
router.post('/get-undownloaded', requireAccess('PUT'), getUndownloadedPuts);
router.post('/get-undownoaded', requireAccess('PUT'), getUndownloadedPuts);
router.post('/download-text-file', requireAccess('PUT'), downloadFile);
router.post('/find-by-model-and-qty', findByModelAndQty);
router.get('/import-metadata/summary', authorize('ADMIN'), getImportMetadataSummary);
router.get('/import-metadata/missing-serials', authorize('ADMIN'), exportMissingMetadataSerials);
router.post('/import-metadata', authorize('ADMIN'), importSerialMetadata);


module.exports = router;
