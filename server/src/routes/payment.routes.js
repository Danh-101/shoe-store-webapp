import { Router } from 'express';
import {
  createPayment,
  readPaymentStatus,
  resumePayment,
  retryPayment,
  switchPaymentToCod,
  vnpayIpn,
  vnpayReturn,
} from '../controllers/payment.controller.js';
import { strictOptionalMember } from '../middlewares/memberAuth.js';

const router = Router();

// Provider callbacks must remain public and precede the dynamic attempt route.
router.get('/payments/vnpay/ipn', vnpayIpn);
router.get('/payments/vnpay/return', vnpayReturn);
router.post('/payments/vnpay/create', strictOptionalMember, createPayment);
router.post('/payments/:paymentAttemptId/resume', strictOptionalMember, resumePayment);
router.post('/payments/:paymentAttemptId/retry', strictOptionalMember, retryPayment);
router.post('/payments/:paymentAttemptId/switch-cod', strictOptionalMember, switchPaymentToCod);
router.get('/payments/:paymentAttemptId/status', strictOptionalMember, readPaymentStatus);

export default router;
