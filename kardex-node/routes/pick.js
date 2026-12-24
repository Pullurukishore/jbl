const express = require("express");
const router = express.Router();
const { createPick, createBinPick, getPickPlan, updatePick, deletePick, getPick, getAll, getUndownloadedPicks, downloadFile, validateSerialForPick, getMaxPickQuantity, updateMaxPickQuantity, getBinLocks, acquireBinLocksHandler, heartbeatBinLocksHandler, releaseBinLocksHandler } = require("../controllers/pick");
const { requireAccess, authorize } = require("../middleware/auth");

router.get('/bin-locks', requireAccess('PICK'), getBinLocks);
router.post('/bin-locks/acquire', requireAccess('PICK'), acquireBinLocksHandler);
router.post('/bin-locks/heartbeat', requireAccess('PICK'), heartbeatBinLocksHandler);
router.post('/bin-locks/release', requireAccess('PICK'), releaseBinLocksHandler);
router.get('/max-quantity', requireAccess('PICK'), getMaxPickQuantity);
router.put('/max-quantity', authorize('ADMIN'), updateMaxPickQuantity);
router.post('/plan', requireAccess('PICK'), getPickPlan);
router.get('/create-bin/:huId/:modelNumber/:qty', requireAccess('PICK'), createBinPick);
router.get('/create/:modelNumber/:qty', requireAccess('PICK'), createPick);
router.post('/create/:modelNumber/:qty', requireAccess('PICK'), createPick);
router.post('/validate-serial', requireAccess('PICK'), validateSerialForPick);
router.put('/update/:id', requireAccess('PICK'), updatePick);
router.get('/get-all', getAll);
router.delete('/delete/:id', requireAccess('PICK'), deletePick);
router.get('/get/:id', getPick);
router.post('/get-undownloaded', requireAccess('PICK'), getUndownloadedPicks);
router.post('/get-undownoaded', requireAccess('PICK'), getUndownloadedPicks);
router.post('/download-text-file', requireAccess('PICK'), downloadFile);

module.exports = router;
