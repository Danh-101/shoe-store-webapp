import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import app from '../src/app.js';
import prisma from '../src/config/db.js';
import { updateAdminOrderStatus } from '../src/services/admin-order.service.js';
import { reconcilePaymentAttempt, runPaymentReconciliationSweep } from '../src/services/payment-reconciliation.service.js';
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

    await runPaymentReconciliationSweep({
      now: new Date(),
      queryFn: async () => { throw new Error('must not query a FAILED attempt'); },
    });
    assert.equal((await prisma.order.findUnique({ where: { checkoutIntentId: fixture.intent.id } })).status, 'PENDING');

    assert.equal((await sendIpn(signedIpn(second, { responseCode: '24', transactionStatus: '02', transactionNo: '654321' }))).body.RspCode, '00');
    await prisma.order.update({
      where: { id: second.orderId },
      data: { paymentDeadlineAt: new Date(Date.now() - 1000) },
    });
    await runPaymentReconciliationSweep({
      now: new Date(),
      queryFn: async () => { throw new Error('must not query a FAILED attempt'); },
    });
    const cancelled = await prisma.order.findUnique({ where: { checkoutIntentId: fixture.intent.id } });
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore);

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

test('payment status requires ownership and Return does not mark an attempt paid', async () => {
  const fixture = await createVerifiedIntent('ownership');
  try {
    const created = await api('/api/payments/vnpay/create', {
      method: 'POST', checkoutToken: fixture.guestToken,
      body: { checkoutIntentId: fixture.intent.id, acceptedQuoteVersion: fixture.intent.quoteVersion, bankCode: 'VNBANK' },
    });
    const attemptId = created.body.data.paymentAttemptId;
    assert.equal((await api(`/api/payments/${attemptId}/status`, { checkoutToken: 'wrong-token' })).status, 403);
    assert.equal((await api(`/api/payments/${attemptId}/status`, { checkoutToken: fixture.guestToken })).status, 200);
    const attempt = await prisma.paymentAttempt.findUnique({ where: { id: attemptId } });
    const response = await fetch(`${baseUrl}/api/payments/vnpay/return?${new URLSearchParams(signedIpn(attempt))}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.notEqual((await prisma.paymentAttempt.findUnique({ where: { id: attemptId } })).status, 'PAID');
  } finally {
    await cleanupIntent(fixture.intent.id);
  }
});

test('verified failure can switch the same Order to COD without a second stock decrement', async () => {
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
  } finally {
    await cleanupIntent(fixture.intent.id);
  }
  assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore);
});

test('mocked QueryDR enforces a persisted 300-second interval and applies only verified payment once', async () => {
  const fixture = await createVerifiedIntent('querydr');
  try {
    const created = await api('/api/payments/vnpay/create', {
      method: 'POST', checkoutToken: fixture.guestToken,
      body: { checkoutIntentId: fixture.intent.id, acceptedQuoteVersion: fixture.intent.quoteVersion, bankCode: 'VNBANK' },
    });
    const attempt = await prisma.paymentAttempt.findUnique({ where: { id: created.body.data.paymentAttemptId } });
    assert.equal(attempt.gatewayExpiresAt.getTime() - attempt.providerCreatedAt.getTime(), 900_000);
    assert.equal(attempt.reservationExpiresAt.getTime() - attempt.gatewayExpiresAt.getTime(), 900_000);
    assert.equal(attempt.nextReconcileAt.getTime(), attempt.gatewayExpiresAt.getTime());
    const pendingBody = signedIpn(attempt, { responseCode: '00', transactionStatus: '01' });
    const firstQueryAt = attempt.gatewayExpiresAt;
    await reconcilePaymentAttempt(attempt.id, {
      now: firstQueryAt,
      queryFn: async () => ({
        body: pendingBody,
        verification: { signatureValid: true, merchantValid: true, referenceValid: true, amountValid: true },
      }),
    });
    const pending = await prisma.paymentAttempt.findUnique({ where: { id: attempt.id } });
    assert.equal(pending.status, 'NEEDS_RECONCILIATION');
    assert.equal(pending.lastReconciledAt.getTime(), firstQueryAt.getTime());
    assert.equal(pending.nextReconcileAt.getTime() - firstQueryAt.getTime(), 300_000);

    const paidBody = signedIpn(attempt, { responseCode: '00', transactionStatus: '00', transactionNo: 'QUERY123' });
    let paidQueryCalls = 0;
    const paidQuery = async () => {
      paidQueryCalls += 1;
      return {
        body: paidBody,
        verification: { signatureValid: true, merchantValid: true, referenceValid: true, amountValid: true },
      };
    };
    const early = await reconcilePaymentAttempt(attempt.id, {
      now: new Date(firstQueryAt.getTime() + 299_999),
      queryFn: paidQuery,
    });
    assert.equal(early.skipped, true);
    assert.ok(['NOT_DUE', 'QUERYDR_MIN_INTERVAL'].includes(early.reason));
    assert.equal(paidQueryCalls, 0);

    const nextQueryAt = new Date(firstQueryAt.getTime() + 300_000);
    await Promise.all([
      reconcilePaymentAttempt(attempt.id, { now: nextQueryAt, queryFn: paidQuery }),
      reconcilePaymentAttempt(attempt.id, { now: nextQueryAt, queryFn: paidQuery }),
    ]);
    assert.equal(paidQueryCalls, 1);
    const applied = await prisma.paymentAttempt.findUnique({ where: { id: attempt.id } });
    assert.equal(applied.status, 'PAID');
    assert.equal(applied.verifiedSource, 'QUERYDR');
  } finally {
    await cleanupIntent(fixture.intent.id);
  }
});

test('QueryDR response 94 remains uncertain and does not release stock before reservation expiry', async () => {
  const fixture = await createVerifiedIntent('querydr-94');
  try {
    const created = await api('/api/payments/vnpay/create', {
      method: 'POST', checkoutToken: fixture.guestToken,
      body: { checkoutIntentId: fixture.intent.id, acceptedQuoteVersion: fixture.intent.quoteVersion, bankCode: 'VNBANK' },
    });
    const attempt = await prisma.paymentAttempt.findUnique({ where: { id: created.body.data.paymentAttemptId } });
    const duplicateRequestBody = signedIpn(attempt, { responseCode: '94', transactionStatus: '01' });
    const result = await reconcilePaymentAttempt(attempt.id, {
      now: attempt.gatewayExpiresAt,
      queryFn: async () => ({
        body: duplicateRequestBody,
        verification: { signatureValid: true, merchantValid: true, referenceValid: true, amountValid: true },
      }),
    });
    assert.equal(result.status, 'NEEDS_RECONCILIATION');
    const uncertain = await prisma.paymentAttempt.findUnique({
      where: { id: attempt.id },
      include: { stockReservations: true },
    });
    const order = await prisma.order.findUnique({ where: { id: uncertain.orderId } });
    assert.equal(uncertain.status, 'NEEDS_RECONCILIATION');
    assert.deepEqual(uncertain.stockReservations.map((item) => item.state), ['HELD']);
    assert.equal(order.status, 'PENDING');
    const audit = await prisma.paymentAuditEvent.findFirst({
      where: { paymentAttemptId: attempt.id, source: 'QUERYDR', responseCode: '94' },
      orderBy: { createdAt: 'desc' },
    });
    assert.ok(audit);
    assert.notEqual(uncertain.status, 'FAILED');
  } finally {
    await cleanupIntent(fixture.intent.id);
  }
});

test('unconfirmed expiry releases reservation once and cancels without guessing payment result', async () => {
  const fixture = await createVerifiedIntent('uncertain');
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
        nextReconcileAt: new Date(now.getTime() - 2000),
      },
    });
    const result = await reconcilePaymentAttempt(attemptId, {
      now,
      queryFn: async () => { throw new Error('mocked provider timeout'); },
    });
    assert.equal(result.cancelled, true);
    const attempt = await prisma.paymentAttempt.findUnique({ where: { id: attemptId }, include: { stockReservations: true } });
    const order = await prisma.order.findUnique({ where: { checkoutIntentId: fixture.intent.id } });
    assert.equal(attempt.status, 'NEEDS_RECONCILIATION');
    assert.deepEqual(attempt.stockReservations.map((item) => item.state), ['RELEASED']);
    assert.equal(order.status, 'CANCELLED');
    assert.equal(order.paymentCancelReason, 'PAYMENT_DEADLINE_EXPIRED');
    assert.equal((await prisma.variant.findUnique({ where: { id: variant.id } })).stock, stockBefore);
  } finally {
    await cleanupIntent(fixture.intent.id);
  }
});
