const express = require("express");
const router = express.Router();
const { createUser, updateUser, deleteUser, getUser, getAll, changePassword, changeOwnPassword, toggleStatus } = require("../controllers/user");
const { authorize } = require("../middleware/auth");

// Authenticated users can change their own password (operators must enter old password; admins do not)
router.post('/change-own-password', changeOwnPassword);

router.post('/create', authorize('ADMIN'), createUser);
router.post('/update/:id', authorize('ADMIN'), updateUser);
router.post('/toggle-status/:id', authorize('ADMIN'), toggleStatus);
router.delete('/delete/:id', authorize('ADMIN'), deleteUser);
router.get('/get/:id', authorize('ADMIN'), getUser);
router.get('/get-all', authorize('ADMIN'), getAll);
router.post('/change-password', authorize('ADMIN'), changePassword);

module.exports = router;
