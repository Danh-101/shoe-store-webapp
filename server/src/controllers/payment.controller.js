import {
  createVnpayPayment,
  getPaymentStatus,
  processVnpayIpn,
  resolveVnpayReturn,
  resumeVnpayPayment,
  retryVnpayPayment,
  switchVnpayOrderToCod,
} from '../services/payment.service.js';
import { syncPaymentAttemptStateOnAccess } from '../services/payment-reconciliation.service.js';
import { normalizeClientIp } from '../services/security-throttle.service.js';

function checkoutActor(req) {
  return {
    memberId: req.member?.id ?? null,
    guestToken: typeof req.headers['x-checkout-token'] === 'string'
      ? req.headers['x-checkout-token']
      : null,
  };
}

function scalarVnpayParams(query) {
  return Object.fromEntries(Object.entries(query || {})
    .filter(([key, value]) => key.startsWith('vnp_') && typeof value === 'string'));
}

export async function createPayment(req, res, next) {
  try {
    const result = await createVnpayPayment(req.body || {}, checkoutActor(req), {
      ipAddress: normalizeClientIp(req),
    });
    res.status(result.idempotentReplay ? 200 : 201).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

export async function resumePayment(req, res, next) {
  try {
    const actor = checkoutActor(req);
    await getPaymentStatus(req.params.paymentAttemptId, actor);
    await syncPaymentAttemptStateOnAccess(req.params.paymentAttemptId);
    const result = await resumeVnpayPayment(req.params.paymentAttemptId, actor, {
      ipAddress: normalizeClientIp(req),
    });
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

export async function retryPayment(req, res, next) {
  try {
    const actor = checkoutActor(req);
    await getPaymentStatus(req.params.paymentAttemptId, actor);
    await syncPaymentAttemptStateOnAccess(req.params.paymentAttemptId);
    const result = await retryVnpayPayment(req.params.paymentAttemptId, req.body || {}, actor, {
      ipAddress: normalizeClientIp(req),
    });
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

export async function readPaymentStatus(req, res, next) {
  try {
    const actor = checkoutActor(req);
    await getPaymentStatus(req.params.paymentAttemptId, actor);
    await syncPaymentAttemptStateOnAccess(req.params.paymentAttemptId);
    const result = await getPaymentStatus(req.params.paymentAttemptId, actor);
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

export async function switchPaymentToCod(req, res, next) {
  try {
    const actor = checkoutActor(req);
    await getPaymentStatus(req.params.paymentAttemptId, actor);
    await syncPaymentAttemptStateOnAccess(req.params.paymentAttemptId);
    const result = await switchVnpayOrderToCod(req.params.paymentAttemptId, actor);
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

export async function vnpayIpn(req, res) {
  try {
    const result = await processVnpayIpn(scalarVnpayParams(req.query));
    res.status(200).json({ RspCode: result.rspCode, Message: result.message });
  } catch {
    res.status(200).json({ RspCode: '99', Message: 'Internal error' });
  }
}

export async function vnpayReturn(req, res, next) {
  try {
    const redirectUrl = await resolveVnpayReturn(scalarVnpayParams(req.query));
    res.redirect(302, redirectUrl);
  } catch (error) {
    next(error);
  }
}
