import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import {
  getMyAddons,
  getAddonLogs,
  sendInvoiceViaWhatsapp,
  sendTaskReminderViaWhatsapp,
  sendMeetingInviteViaWhatsapp,
  rescheduleMeetingViaWhatsapp,
  cancelMeetingViaWhatsapp,
} from '../controllers/whatsappAddonController.js';

const router = Router();

router.use(authenticate);

router.get('/me', getMyAddons);
router.get('/logs', getAddonLogs);
router.post('/send-invoice/:invoiceId', sendInvoiceViaWhatsapp);
router.post('/send-task-reminder/:taskId', sendTaskReminderViaWhatsapp);
router.post('/send-meeting-invite/:meetingId', sendMeetingInviteViaWhatsapp);
router.post('/reschedule-meeting/:meetingId', rescheduleMeetingViaWhatsapp);
router.post('/cancel-meeting/:meetingId', cancelMeetingViaWhatsapp);

export default router;
