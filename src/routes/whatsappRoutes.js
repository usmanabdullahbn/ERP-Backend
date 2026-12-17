const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/whatsappController');
const { protect } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/rbac');

router.post('/test', protect, requireAdmin, ctrl.sendTest);
router.get('/webhook', ctrl.verifyWebhook);
router.post('/webhook', ctrl.receiveWebhook);

module.exports = router;
