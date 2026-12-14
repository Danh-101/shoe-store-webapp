import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import app from '../src/app.js';
import prisma from '../src/config/db.js';
import { updateAdminOrderStatus } from '../src/services/admin-order.service.js';
import {
  runPaymentReconciliationSweep,
  syncPaymentAttemptStateOnAccess,
} from '../src/services/payment-reconciliation.service.js';
import { signVnpayParams } from '../src/utils/vnpay-signature.js';
import { assertIsolatedTestDatabase } from './testDatabaseGuard.js';

const PREFIX = 'vnpay.integration';
const PHONE = '0900000299';
let server;
let baseUrl;
let variant;

async function api(path, { method = 'GET', checkoutToken, body } = {}) {
  const headers = {};
  if (checkoutToken) headers['X-Checkout-Token'] = checkoutToken;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

async function createVerifiedIntent(suffix) {
  const response = await api('/api/checkout/intents', {
    method: 'POST',
    body: {
      email: `${PREFIX}.${suffix}@example.test`,
      receiverName: 'VNPAY Test Receiver',
      receiverPhone: PHONE,
      receiverAddress: 'VNPAY Test Address',
      items: [{
        productSlug: variant.colorway.product.slug,
        colorwaySlug: variant.colorway.slug,
        size: variant.size,
        quantity: 1,
      }],
    },
  });
  assert.equal(response.status, 201);
  await prisma.checkoutIntent.update({
    where: { id: response.body.data.intent.id },
    data: { status: 'EMAIL_VERIFIED', verifiedAt: new Date() },
  });
  return response.body.data;
}

function signedIpn(attempt, { responseCode = '00', transactionStatus = '00', transactionNo = '123456' } = {}) {
  const params = {
    vnp_Amount: String(Math.round(Number(attempt.amount)) * 100),
    vnp_BankCode: 'NCB',
    vnp_OrderInfo: `Thanh toan ${attempt.txnRef}`,
    vnp_PayDate: '20261029120000',
    vnp_ResponseCode: responseCode,
    vnp_TmnCode: process.env.VNP_TMN_CODE,
    vnp_TransactionNo: transactionNo,
    vnp_TransactionStatus: transactionStatus,
    vnp_TxnRef: attempt.txnRef,
  };
  params.vnp_SecureHash = signVnpayParams(params, process.env.VNP_HASH_SECRET);
  return params;
}

async function sendIpn(params) {
  const query = new URLSearchParams(params).toString();
  return api(`/api/payments/vnpay/ipn?${query}`);
}

async function cleanupIntent(intentId) {
  const order = await prisma.order.findUnique({
    where: { checkoutIntentId: intentId },
    include: { paymentAttempts: { include: { stockReservations: true } } },
  });
  if (order) {
    await prisma.$transaction(async (tx) => {
      for (const attempt of order.paymentAttempts) {
        for (const reservation of attempt.stockReservations) {
          if (reservation.state === 'HELD' || reservation.state === 'SOLD') {
            await tx.variant.update({
              where: { id: reservation.variantId },
              data: { stock: { increment: reservation.quantity } },
            });
          }
        }
      }
      await tx.order.update({ where: { id: order.id }, data: { appliedPaymentAttemptId: null } });
      await tx.emailOutbox.deleteMany({
        where: { OR: [{ eventKey: { startsWith: 'payment.confirmed:' } }, { eventKey: `order.created:${order.id}` }] },
      });
      await tx.paymentException.deleteMany({ where: { orderId: order.id } });
      await tx.paymentAuditEvent.deleteMany({ where: { paymentAttempt: { orderId: order.id } } });
      await tx.stockReservation.deleteMany({ where: { paymentAttempt: { orderId: order.id } } });
      await tx.paymentAttempt.deleteMany({ where: { orderId: order.id } });
      await tx.orderStatusHistory.deleteMany({ where: { orderId: order.id } });
      await tx.orderItem.deleteMany({ where: { orderId: order.id } });
      await tx.order.delete({ where: { id: order.id } });
      await tx.checkoutIntent.delete({ where: { id: intentId } });
    });
  } else {
    await prisma.checkoutIntent.deleteMany({ where: { id: intentId } });
  }
}

before(async () => {
  await assertIsolatedTestDatabase(prisma);
  variant = await prisma.variant.findFirst({
    where: { stock: { gte: 10 }, colorway: { isActive: true, product: { isActive: true, brand: { isActive: true } } } },
    include: { colorway: { include: { product: true } } },
  });
  assert.ok(variant);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  const intents = await prisma.checkoutIntent.findMany({ where: { email: { contains: PREFIX } }, select: { id: true } });
  for (const intent of intents) await cleanupIntent(intent.id);
  await prisma.securityThrottle.deleteMany({ where: { scope: { startsWith: 'VNPAY_' } } });
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

test('concurrent create is idempotent; forged IPN is rejected; valid duplicate is applied once', async () => {
  const fixture = await createVerifiedIntent('paid');
  const stockBefore = (await prisma.variant.findUnique({ where: { id: variant.id } })).stock;
  try {
    const requests = await Promise.all([
      api('/api/payments/vnpay/create', {
        method: 'POST', checkoutToken: fixture.guestToken,
        body: { checkoutIntentId: fixture.intent.id, acceptedQuoteVersion: fixture.intent.quoteVersion, bankCode: 'VNBANK' },
      }),
      api('/api/payments/vnpay/create', {
        method: 'POST', checkoutToken: fixture.guestToken,
        body: { checkoutIntentId: fixture.intent.id, acceptedQuoteVersion: fixture.intent.quoteVersion, bankCode: 'VNBANK' },
      }),
    ]);
    assert.deepEqual(requests.map((item) => item.status).sort(), [200, 201]);
    assert.equal(requests[0].body.data.orderCode, requests[1].body.data.orderCode);
    assert.equal(await prisma.order.count({ where: { checkoutIntentId: fixture.intent.id } }), 1);
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore - 1);
    assert.equal(await prisma.emailOutbox.count({ where: { recipient: `${PREFIX}.paid@example.test` } }), 0);

    const attempt = await prisma.paymentAttempt.findUnique({
      where: { id: requests[0].body.data.paymentAttemptId },
    });
    await assert.rejects(
      updateAdminOrderStatus(requests[0].body.data.orderCode, { status: 'PREPARING' }),
      (error) => error.code === 'ORDER_STATUS_NOT_ALLOWED'
    );
    const forged = signedIpn(attempt);
    forged.vnp_SecureHash = '0'.repeat(128);
    assert.equal((await sendIpn(forged)).body.RspCode, '97');
    assert.equal((await prisma.paymentAttempt.findUnique({ where: { id: attempt.id } })).status, 'PENDING');

    const wrongAmount = signedIpn(attempt);
    wrongAmount.vnp_Amount = String(Number(wrongAmount.vnp_Amount) + 100);
    wrongAmount.vnp_SecureHash = signVnpayParams(wrongAmount, process.env.VNP_HASH_SECRET);
    assert.equal((await sendIpn(wrongAmount)).body.RspCode, '04');

    const callbacks = await Promise.all([sendIpn(signedIpn(attempt)), sendIpn(signedIpn(attempt))]);
    assert.deepEqual(callbacks.map((item) => item.body.RspCode).sort(), ['00', '02']);
    const stored = await prisma.paymentAttempt.findUnique({ where: { id: attempt.id }, include: { stockReservations: true } });
    assert.equal(stored.status, 'PAID');
    assert.ok(stored.appliedToOrderAt);
    assert.deepEqual(stored.stockReservations.map((item) => item.state), ['SOLD']);
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore - 1);
    assert.equal(await prisma.emailOutbox.count({ where: { eventKey: `payment.confirmed:${attempt.id}` } }), 1);
    assert.equal((await api(`/api/payments/${attempt.id}/resume`, { method: 'POST', checkoutToken: fixture.guestToken, body: {} })).status, 409);
    assert.equal((await api(`/api/payments/${attempt.id}/retry`, { method: 'POST', checkoutToken: fixture.guestToken, body: { bankCode: 'VNBANK' } })).status, 409);
    assert.equal((await api(`/api/payments/${attempt.id}/switch-cod`, { method: 'POST', checkoutToken: fixture.guestToken, body: {} })).status, 409);
  } finally {
    await cleanupIntent(fixture.intent.id);
  }
  assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore);
});

test('FAILED keeps Order stock; retry does not decrement again; deadline releases once; late paid is not applied', async () => {
  const fixture = await createVerifiedIntent('retry');
  const stockBefore = (await prisma.variant.findUnique({ where: { id: variant.id } })).stock;
  try {
    const created = await api('/api/payments/vnpay/create', {
      method: 'POST', checkoutToken: fixture.guestToken,
      body: { checkoutIntentId: fixture.intent.id, acceptedQuoteVersion: fixture.intent.quoteVersion, bankCode: 'VNBANK' },
    });
    assert.equal(created.status, 201);
    const first = await prisma.paymentAttempt.findUnique({ where: { id: created.body.data.paymentAttemptId } });
    assert.equal((await sendIpn(signedIpn(first, { responseCode: '24', transactionStatus: '02' }))).body.RspCode, '00');
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore - 1);

    const retried = await api(`/api/payments/${first.id}/retry`, {
      method: 'POST', checkoutToken: fixture.guestToken, body: { bankCode: 'VNPAYQR' },
    });
    assert.equal(retried.status, 201);
    const second = await prisma.paymentAttempt.findUnique({ where: { id: retried.body.data.paymentAttemptId } });
    assert.notEqual(second.txnRef, first.txnRef);
    assert.equal(Number(second.amount), Number(first.amount));
    assert.equal(second.bankCode, 'VNPAYQR');
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore - 1);

    await runPaymentReconciliationSweep({ now: new Date() });
    assert.equal((await prisma.order.findUnique({ where: { checkoutIntentId: fixture.intent.id } })).status, 'PENDING');

    assert.equal((await sendIpn(signedIpn(second, { responseCode: '24', transactionStatus: '02', transactionNo: '654321' }))).body.RspCode, '00');
    await prisma.order.update({
      where: { id: second.orderId },
      data: { paymentDeadlineAt: new Date(Date.now() - 1000) },
    });
    await runPaymentReconciliationSweep({ now: new Date() });
    const cancelled = await prisma.order.findUnique({ where: { checkoutIntentId: fixture.intent.id } });
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore);

    assert.equal((await api(`/api/payments/${second.id}/retry`, {
      method: 'POST', checkoutToken: fixture.guestToken, body: { bankCode: 'VNBANK' },
    })).status, 409);
    assert.equal((await api(`/api/payments/${second.id}/switch-cod`, {
      method: 'POST', checkoutToken: fixture.guestToken, body: {},
    })).status, 409);

    assert.equal((await sendIpn(signedIpn(second, { transactionNo: 'LATE123' }))).body.RspCode, '00');
    const afterLate = await prisma.order.findUnique({ where: { id: cancelled.id } });
    assert.equal(afterLate.status, 'CANCELLED');
    assert.equal(afterLate.paymentStatus, 'REFUND_REQUIRED');
    assert.equal(afterLate.appliedPaymentAttemptId, null);
    assert.equal(await prisma.paymentException.count({
      where: { paymentAttemptId: second.id, reason: 'LATE_PAYMENT' },
    }), 1);
    assert.equal(await prisma.emailOutbox.count({ where: { eventKey: `payment.confirmed:${second.id}` } }), 0);
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore);
  } finally {
    await cleanupIntent(fixture.intent.id);
  }
});

test('PENDING resume reuses exact attempt without extra order or stock decrement; Return moves PENDING to NEEDS_RECONCILIATION without confirming', async () => {
  const fixture = await createVerifiedIntent('resume-ownership');
  const stockBefore = (await prisma.variant.findUnique({ where: { id: variant.id } })).stock;
  try {
    const created = await api('/api/payments/vnpay/create', {
      method: 'POST', checkoutToken: fixture.guestToken,
      body: { checkoutIntentId: fixture.intent.id, acceptedQuoteVersion: fixture.intent.quoteVersion, bankCode: 'VNBANK' },
    });
    const attemptId = created.body.data.paymentAttemptId;
    assert.equal(created.body.data.paymentActions.canResumePendingAttempt, true);
    assert.equal(created.body.data.paymentActions.canPayNow, false);

    assert.equal((await api(`/api/payments/${attemptId}/status`, { checkoutToken: 'wrong-token' })).status, 403);
    assert.equal((await api(`/api/payments/${attemptId}/resume`, { method: 'POST', checkoutToken: 'wrong-token', body: {} })).status, 403);

    const statusRes = await api(`/api/payments/${attemptId}/status`, { checkoutToken: fixture.guestToken });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.data.paymentActions.canResumePendingAttempt, true);

    const resumed = await api(`/api/payments/${attemptId}/resume`, {
      method: 'POST', checkoutToken: fixture.guestToken, body: {},
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.body.data.paymentAttemptId, attemptId);
    assert.equal(resumed.body.data.paymentUrl, created.body.data.paymentUrl);
    assert.equal(await prisma.order.count({ where: { checkoutIntentId: fixture.intent.id } }), 1);
    assert.equal(await prisma.paymentAttempt.count({ where: { orderId: (await prisma.order.findUnique({ where: { checkoutIntentId: fixture.intent.id } })).id } }), 1);
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore - 1);

    const attempt = await prisma.paymentAttempt.findUnique({ where: { id: attemptId } });
    const invalidReturnParams = signedIpn(attempt);
    invalidReturnParams.vnp_SecureHash = '0'.repeat(128);
    const invalidReturn = await fetch(`${baseUrl}/api/payments/vnpay/return?${new URLSearchParams(invalidReturnParams)}`, { redirect: 'manual' });
    assert.equal(invalidReturn.status, 302);
    assert.equal((await prisma.paymentAttempt.findUnique({ where: { id: attemptId } })).status, 'PENDING');
    assert.equal((await api(`/api/payments/${attemptId}/status`, { checkoutToken: fixture.guestToken })).body.data.paymentActions.canResumePendingAttempt, true);

    const response = await fetch(`${baseUrl}/api/payments/vnpay/return?${new URLSearchParams(signedIpn(attempt))}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    const afterReturn = await prisma.paymentAttempt.findUnique({ where: { id: attemptId } });
    assert.equal(afterReturn.status, 'NEEDS_RECONCILIATION');
    assert.equal(afterReturn.nextReconcileAt, null);

    const statusAfterReturn = await api(`/api/payments/${attemptId}/status`, { checkoutToken: fixture.guestToken });
    assert.equal(statusAfterReturn.body.data.paymentActions.canResumePendingAttempt, false);
    assert.equal(statusAfterReturn.body.data.paymentActions.canPayNow, false);
    assert.equal(statusAfterReturn.body.data.paymentActions.blockedReason, 'PAYMENT_RESULT_UNCERTAIN');
  } finally {
    await cleanupIntent(fixture.intent.id);
  }
  assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore);
});

test('verified failure can switch the same Order to COD once without duplicate stock decrement or email', async () => {
  const fixture = await createVerifiedIntent('switch-cod');
  const stockBefore = (await prisma.variant.findUnique({ where: { id: variant.id } })).stock;
  try {
    const created = await api('/api/payments/vnpay/create', {
      method: 'POST', checkoutToken: fixture.guestToken,
      body: { checkoutIntentId: fixture.intent.id, acceptedQuoteVersion: fixture.intent.quoteVersion, bankCode: 'VNBANK' },
    });
    const attempt = await prisma.paymentAttempt.findUnique({ where: { id: created.body.data.paymentAttemptId } });
    await sendIpn(signedIpn(attempt, { responseCode: '24', transactionStatus: '02' }));
    const switched = await api(`/api/payments/${attempt.id}/switch-cod`, {
      method: 'POST', checkoutToken: fixture.guestToken, body: {},
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.data.paymentMethod, 'COD');
    assert.equal(switched.body.data.paymentStatus, 'NOT_REQUIRED');
    const order = await prisma.order.findUnique({
      where: { id: attempt.orderId }, include: { stockReservations: true, paymentAttempts: true },
    });
    assert.equal(order.paymentDeadlineAt, null);
    assert.equal(order.paymentAttempts.length, 1);
    assert.deepEqual(order.stockReservations.map((item) => item.state), ['SOLD']);
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore - 1);
    assert.equal(await prisma.emailOutbox.count({ where: { eventKey: `order.created:${order.id}` } }), 1);
    assert.equal((await api(`/api/payments/${attempt.id}/switch-cod`, {
      method: 'POST', checkoutToken: fixture.guestToken, body: {},
    })).status, 409);

    assert.equal((await sendIpn(signedIpn(attempt, { transactionNo: 'DUPCOD1' }))).body.RspCode, '00');
    const orderAfterDup = await prisma.order.findUnique({ where: { id: attempt.orderId } });
    assert.equal(orderAfterDup.status, 'PENDING');
    assert.equal(orderAfterDup.paymentMethod, 'COD');
    assert.equal(await prisma.paymentException.count({
      where: { paymentAttemptId: attempt.id, reason: 'DUPLICATE_PAYMENT' },
    }), 1);
  } finally {
    await cleanupIntent(fixture.intent.id);
  }
  assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore);
});

test('uncertain IPN codes (07, 04) and expired 15m window stay NEEDS_RECONCILIATION without QueryDR or retry unlock', async () => {
  const fixture = await createVerifiedIntent('uncertain-codes');
  const stockBefore = (await prisma.variant.findUnique({ where: { id: variant.id } })).stock;
  const origFetch = globalThis.fetch;
  let externalFetchCalls = 0;
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith(baseUrl)) externalFetchCalls += 1;
    return origFetch(url, opts);
  };
  try {
    const created = await api('/api/payments/vnpay/create', {
      method: 'POST', checkoutToken: fixture.guestToken,
      body: { checkoutIntentId: fixture.intent.id, acceptedQuoteVersion: fixture.intent.quoteVersion, bankCode: 'VNBANK' },
    });
    const attemptId = created.body.data.paymentAttemptId;
    await prisma.paymentAttempt.update({
      where: { id: attemptId },
      data: { gatewayExpiresAt: new Date(Date.now() - 1000) },
    });

    const statusAfterWindow = await api(`/api/payments/${attemptId}/status`, { checkoutToken: fixture.guestToken });
    assert.equal(statusAfterWindow.status, 200);
    assert.equal(statusAfterWindow.body.data.attemptStatus, 'NEEDS_RECONCILIATION');
    assert.equal(statusAfterWindow.body.data.paymentActions.canResumePendingAttempt, false);
    assert.equal(statusAfterWindow.body.data.paymentActions.canPayNow, false);
    assert.equal(statusAfterWindow.body.data.paymentActions.blockedReason, 'PAYMENT_RESULT_UNCERTAIN');

    const resumeExpired = await api(`/api/payments/${attemptId}/resume`, {
      method: 'POST', checkoutToken: fixture.guestToken, body: {},
    });
    assert.equal(resumeExpired.status, 409);

    const attempt = await prisma.paymentAttempt.findUnique({ where: { id: attemptId } });
    assert.equal((await sendIpn(signedIpn(attempt, { responseCode: '99', transactionStatus: '02' }))).body.RspCode, '00');
    const after99 = await api(`/api/payments/${attemptId}/status`, { checkoutToken: fixture.guestToken });
    assert.equal(after99.body.data.attemptStatus, 'NEEDS_RECONCILIATION');
    assert.equal(after99.body.data.paymentActions.canPayNow, false);
    assert.equal(after99.body.data.paymentActions.canSwitchToCod, false);

    assert.equal((await sendIpn(signedIpn(attempt, { responseCode: '07', transactionStatus: '07' }))).body.RspCode, '00');
    const after07 = await api(`/api/payments/${attemptId}/status`, { checkoutToken: fixture.guestToken });
    assert.equal(after07.body.data.attemptStatus, 'NEEDS_RECONCILIATION');
    assert.equal(after07.body.data.paymentActions.canPayNow, false);
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore - 1);
    assert.equal(externalFetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    await cleanupIntent(fixture.intent.id);
  }
});

test('unconfirmed deadline expiry releases reservation once via worker and sync helper without QueryDR', async () => {
  const fixture = await createVerifiedIntent('uncertain-expiry');
  const stockBefore = (await prisma.variant.findUnique({ where: { id: variant.id } })).stock;
  try {
    const created = await api('/api/payments/vnpay/create', {
      method: 'POST', checkoutToken: fixture.guestToken,
      body: { checkoutIntentId: fixture.intent.id, acceptedQuoteVersion: fixture.intent.quoteVersion, bankCode: 'VNBANK' },
    });
    const attemptId = created.body.data.paymentAttemptId;
    const now = new Date();
    const paymentAttempt = await prisma.paymentAttempt.findUnique({ where: { id: attemptId } });
    await prisma.order.update({
      where: { id: paymentAttempt.orderId },
      data: { paymentDeadlineAt: new Date(now.getTime() - 1000) },
    });
    await prisma.paymentAttempt.update({
      where: { id: attemptId },
      data: {
        gatewayExpiresAt: new Date(now.getTime() - 2000),
        reservationExpiresAt: new Date(now.getTime() - 1000),
      },
    });
    const result = await syncPaymentAttemptStateOnAccess(attemptId, { now });
    assert.equal(result.cancelled, true);
    const attempt = await prisma.paymentAttempt.findUnique({ where: { id: attemptId }, include: { stockReservations: true } });
    const order = await prisma.order.findUnique({ where: { checkoutIntentId: fixture.intent.id } });
    assert.equal(attempt.status, 'NEEDS_RECONCILIATION');
    assert.equal(attempt.nextReconcileAt, null);
    assert.deepEqual(attempt.stockReservations.map((item) => item.state), ['RELEASED']);
    assert.equal(order.status, 'CANCELLED');
    assert.equal(order.paymentStatus, 'NEEDS_RECONCILIATION');
    assert.equal(order.paymentCancelReason, 'PAYMENT_DEADLINE_EXPIRED');
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore);
  } finally {
    await cleanupIntent(fixture.intent.id);
  }
});
