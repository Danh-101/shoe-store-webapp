import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { getVnpayConfig } from '../src/config/vnpay.js';
import {
  canonicalizeVnpayParams,
  signVnpayParams,
  signVnpayPipeData,
  verifyVnpayParams,
} from '../src/utils/vnpay-signature.js';
import {
  buildVnpayPaymentUrl,
  queryVnpayTransaction,
  verifyQueryDrResponse,
} from '../src/services/vnpay-gateway.service.js';
import { reconcilePaymentAttempt } from '../src/services/payment-reconciliation.service.js';
import {
  gatewayExpiryForAttempt,
  initialPaymentDeadline,
  parseVnpayBankCode,
  paymentActionsForOrder,
} from '../src/services/payment-policy.service.js';
import { getPaymentMethodLabel } from '../../client/src/utils/paymentPresentation.js';
import { serializePublicOrder } from '../src/services/order.service.js';

const ENV = {
  VNP_ENVIRONMENT: 'SANDBOX',
  VNP_TMN_CODE: 'TESTVNP1',
  VNP_HASH_SECRET: 'unit-test-vnpay-secret',
  VNP_SANDBOX_URL: 'https://sandbox.vnpaytest.vn/paymentv2/vpcpay.html',
  // Candidate QueryDR endpoint only. Unit tests never call the live provider.
  VNP_QUERYDR_URL: 'https://sandbox.vnpaytest.vn/merchant_webapi/api/transaction',
  PUBLIC_BASE_URL: 'https://public.example.test',
  APP_BASE_URL: 'http://localhost:5173',
  VNP_EXPIRE_SECONDS: '900',
};

function fakeReconciliationDb(seed) {
  const state = { reconcileCount: 0, lastReconciledAt: null, ...seed };
  const auditEvents = [];
  const db = {
    state,
    auditEvents,
    paymentAttempt: {
      async findUnique() {
        return { ...state };
      },
      async updateMany({ data }) {
        if (data.reconcileCount) {
          const cutoff = new Date(data.lastReconciledAt.getTime() - 300_000);
          if (!['PENDING', 'NEEDS_RECONCILIATION'].includes(state.status)
              || (state.lastReconciledAt && state.lastReconciledAt > cutoff)) {
            return { count: 0 };
          }
          state.reconcileCount += 1;
          state.lastReconciledAt = data.lastReconciledAt;
          state.nextReconcileAt = data.nextReconcileAt;
          return { count: 1 };
        }
        if (Object.hasOwn(data, 'status')) state.status = data.status;
        if (Object.hasOwn(data, 'nextReconcileAt')) state.nextReconcileAt = data.nextReconcileAt;
        return { count: 1 };
      },
    },
    paymentAuditEvent: {
      async create({ data }) {
        auditEvents.push(data);
        return data;
      },
    },
    order: {
      async findUnique() {
        return {
          id: state.orderId,
          status: 'PENDING',
          paymentMethod: 'VNPAY',
          appliedPaymentAttemptId: null,
          createdAt: state.createdAt,
          paymentDeadlineAt: state.reservationExpiresAt,
          paymentAttempts: [{ ...state }],
        };
      },
      async updateMany({ data }) {
        state.orderPaymentStatus = data.paymentStatus;
        return { count: 1 };
      },
    },
    stockReservation: { async findMany() { return []; } },
    orderStatusHistory: { async create() { return {}; } },
    async $queryRaw() { return []; },
  };
  db.$transaction = async (callback) => callback(db);
  return db;
}

test('VNPAY canonicalization follows official sorted key and plus-space format', () => {
  const params = {
    vnp_Version: '2.1.0',
    vnp_TxnRef: '5',
    vnp_TmnCode: 'DEMOV210',
    vnp_ReturnUrl: 'https://domainmerchant.vn/ReturnUrl',
    vnp_OrderType: 'other',
    vnp_OrderInfo: 'Thanh toan don hang :5',
    vnp_Locale: 'vn',
    vnp_IpAddr: '127.0.0.1',
    vnp_CurrCode: 'VND',
    vnp_CreateDate: '20210801153333',
    vnp_Command: 'pay',
    vnp_Amount: '1806000',
  };
  assert.equal(
    canonicalizeVnpayParams(params),
    'vnp_Amount=1806000&vnp_Command=pay&vnp_CreateDate=20210801153333&vnp_CurrCode=VND&vnp_IpAddr=127.0.0.1&vnp_Locale=vn&vnp_OrderInfo=Thanh+toan+don+hang+%3A5&vnp_OrderType=other&vnp_ReturnUrl=https%3A%2F%2Fdomainmerchant.vn%2FReturnUrl&vnp_TmnCode=DEMOV210&vnp_TxnRef=5&vnp_Version=2.1.0'
  );
});

test('VNPAY PAY URL signs server amount*100 and rejects modified data', () => {
  const createdAt = new Date('2026-10-29T03:00:00.000Z');
  const expiresAt = new Date('2026-10-29T03:05:00.000Z');
  const built = buildVnpayPaymentUrl({
    txnRef: 'SLTEST123', amountVnd: 18060, ipAddress: '127.0.0.1',
    orderInfo: 'Thanh toan don hang SL-1', createdAt, expiresAt, bankCode: 'VNBANK',
  }, ENV);
  assert.equal(getVnpayConfig(ENV).expireSeconds, 900);
  assert.equal(expiresAt.getTime() - createdAt.getTime(), 300_000);
  assert.equal(built.params.vnp_Amount, '1806000');
  assert.equal(built.params.vnp_CreateDate, '20261029100000');
  assert.equal(built.params.vnp_ExpireDate, '20261029100500');
  assert.equal(built.params.vnp_BankCode, 'VNBANK');
  assert.equal(new URL(built.paymentUrl).origin, 'https://sandbox.vnpaytest.vn');
  const parsed = Object.fromEntries(new URL(built.paymentUrl).searchParams.entries());
  assert.equal(verifyVnpayParams(parsed, ENV.VNP_HASH_SECRET), true);
  parsed.vnp_Amount = '1806100';
  assert.equal(verifyVnpayParams(parsed, ENV.VNP_HASH_SECRET), false);
});

test('QueryDR uses the configured candidate endpoint without live provider traffic', async () => {
  let request;
  const attempt = {
    txnRef: 'SLQUERYENDPOINT',
    amount: 5000,
    providerCreatedAt: new Date('2026-10-29T03:00:00.000Z'),
  };
  await queryVnpayTransaction(attempt, {
    env: ENV,
    now: new Date('2026-10-29T03:05:00.000Z'),
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({}) };
    },
  });
  assert.equal(request.url, ENV.VNP_QUERYDR_URL);
  assert.equal(request.options.method, 'POST');
  const body = JSON.parse(request.options.body);
  assert.equal(body.vnp_Version, '2.1.0');
  assert.equal(body.vnp_Command, 'querydr');
});

test('QueryDR mock persists a 300-second claim and treats code 94 or network errors as uncertain', async () => {
  const firstQueryAt = new Date('2026-10-29T03:05:00.000Z');
  const db = fakeReconciliationDb({
    id: 'attempt-1',
    orderId: 1,
    txnRef: 'SLQUERYCLAIM',
    amount: 5000,
    status: 'PENDING',
    createdAt: new Date('2026-10-29T03:00:00.000Z'),
    reservationExpiresAt: new Date('2026-10-29T04:00:00.000Z'),
    nextReconcileAt: firstQueryAt,
  });
  let queryCalls = 0;
  const duplicateRequest = async () => {
    queryCalls += 1;
    await Promise.resolve();
    return {
      body: { vnp_ResponseCode: '94', vnp_TransactionStatus: '01' },
      verification: { signatureValid: true, merchantValid: true, referenceValid: true, amountValid: true },
    };
  };
  const concurrent = await Promise.all([
    reconcilePaymentAttempt('attempt-1', { now: firstQueryAt, env: ENV, queryFn: duplicateRequest, db }),
    reconcilePaymentAttempt('attempt-1', { now: firstQueryAt, env: ENV, queryFn: duplicateRequest, db }),
  ]);
  assert.equal(queryCalls, 1);
  assert.equal(concurrent.filter((item) => item.skipped).length, 1);
  assert.equal(db.state.status, 'NEEDS_RECONCILIATION');
  assert.equal(db.state.nextReconcileAt.getTime() - firstQueryAt.getTime(), 300_000);
  assert.equal(db.auditEvents.at(-1).responseCode, '94');

  const early = await reconcilePaymentAttempt('attempt-1', {
    now: new Date(firstQueryAt.getTime() + 299_999),
    env: ENV,
    queryFn: duplicateRequest,
    db,
  });
  assert.ok(['NOT_DUE', 'QUERYDR_MIN_INTERVAL'].includes(early.reason));
  assert.equal(queryCalls, 1);

  const networkError = await reconcilePaymentAttempt('attempt-1', {
    now: new Date(firstQueryAt.getTime() + 300_000),
    env: ENV,
    queryFn: async () => {
      queryCalls += 1;
      throw new Error('mocked network failure');
    },
    db,
  });
  assert.equal(networkError.queryError, true);
  assert.equal(queryCalls, 2);
  assert.equal(db.state.status, 'NEEDS_RECONCILIATION');
  assert.equal(db.auditEvents.at(-1).eventType, 'QUERY_FAILED');
});

test('HMAC implementation matches independent Node crypto calculation', () => {
  const params = { vnp_TmnCode: 'TESTVNP1', vnp_TxnRef: 'ABC', vnp_Amount: '500000' };
  const canonical = canonicalizeVnpayParams(params);
  const independent = createHmac('sha512', ENV.VNP_HASH_SECRET).update(canonical, 'utf8').digest('hex');
  assert.equal(signVnpayParams(params, ENV.VNP_HASH_SECRET), independent);
});

test('QueryDR verification checks signature, merchant, reference and amount separately', () => {
  const attempt = { txnRef: 'SLQUERY1', amount: 5000 };
  const response = {
    vnp_ResponseId: 'R1', vnp_Command: 'querydr', vnp_ResponseCode: '00', vnp_Message: 'Success',
    vnp_TmnCode: ENV.VNP_TMN_CODE, vnp_TxnRef: attempt.txnRef, vnp_Amount: '500000',
    vnp_BankCode: 'NCB', vnp_PayDate: '20261029101010', vnp_TransactionNo: '12345',
    vnp_TransactionType: '01', vnp_TransactionStatus: '00', vnp_OrderInfo: 'Query',
    vnp_PromotionCode: '', vnp_PromotionAmount: '',
  };
  response.vnp_SecureHash = signVnpayPipeData([
    response.vnp_ResponseId, response.vnp_Command, response.vnp_ResponseCode, response.vnp_Message,
    response.vnp_TmnCode, response.vnp_TxnRef, response.vnp_Amount, response.vnp_BankCode,
    response.vnp_PayDate, response.vnp_TransactionNo, response.vnp_TransactionType,
    response.vnp_TransactionStatus, response.vnp_OrderInfo, response.vnp_PromotionCode,
    response.vnp_PromotionAmount,
  ], ENV.VNP_HASH_SECRET);
  assert.deepEqual(verifyQueryDrResponse(response, attempt, ENV), {
    signatureValid: true, merchantValid: true, referenceValid: true, amountValid: true,
  });
  assert.equal(verifyQueryDrResponse({ ...response, vnp_Amount: '500100' }, attempt, ENV).amountValid, false);
  assert.equal(verifyQueryDrResponse({ ...response, vnp_TmnCode: 'WRONG' }, attempt, ENV).merchantValid, false);
});

test('missing VNPAY credentials fail closed', () => {
  assert.throws(
    () => buildVnpayPaymentUrl({ txnRef: 'A', amountVnd: 1, ipAddress: '127.0.0.1', orderInfo: 'A', createdAt: new Date(), expiresAt: new Date() }, {}),
    (error) => error.code === 'VNPAY_NOT_CONFIGURED'
  );
});

test('B3.14 policy fixes Order deadline at 1800 seconds and caps attempts at 900 seconds', () => {
  const createdAt = new Date('2026-12-13T12:00:00.000Z');
  const deadline = initialPaymentDeadline(createdAt);
  assert.equal(deadline.getTime() - createdAt.getTime(), 1_800_000);
  assert.equal(gatewayExpiryForAttempt(createdAt, deadline, 900).getTime() - createdAt.getTime(), 900_000);
  const retryAt = new Date(createdAt.getTime() + 1_500_000);
  assert.equal(gatewayExpiryForAttempt(retryAt, deadline, 900).getTime(), deadline.getTime());
});

test('B3.14 exposes actions only after a verified failure before the fixed deadline', () => {
  const order = {
    status: 'PENDING', paymentMethod: 'VNPAY', paymentStatus: 'FAILED',
    paymentDeadlineAt: new Date('2026-12-13T12:30:00.000Z'), appliedPaymentAttemptId: null,
  };
  const now = new Date('2026-12-13T12:20:00.000Z');
  assert.equal(paymentActionsForOrder(order, { id: 'failed', status: 'FAILED' }, now).canPayNow, true);
  const uncertain = paymentActionsForOrder(order, { id: 'pending', status: 'NEEDS_RECONCILIATION' }, now);
  assert.equal(uncertain.canPayNow, false);
  assert.equal(uncertain.blockedReason, 'PAYMENT_RESULT_UNCERTAIN');
  assert.equal(paymentActionsForOrder(order, { id: 'failed', status: 'FAILED' }, order.paymentDeadlineAt).canPayNow, false);
  const released = paymentActionsForOrder(
    { ...order, stockReservations: [{ state: 'RELEASED' }] },
    { id: 'failed', status: 'FAILED' },
    now
  );
  assert.equal(released.canPayNow, false);
  assert.equal(released.blockedReason, 'PAYMENT_RESERVATION_UNAVAILABLE');
});

test('B3.14 bank code and payment-method display contracts are strict', () => {
  assert.equal(parseVnpayBankCode('VNBANK'), 'VNBANK');
  assert.equal(parseVnpayBankCode('VNPAYQR'), 'VNPAYQR');
  assert.throws(() => parseVnpayBankCode('NCB'), (error) => error.code === 'VNPAY_BANK_CODE_INVALID');
  assert.equal(getPaymentMethodLabel('COD'), 'Thanh toán khi nhận hàng (COD)');
  assert.equal(getPaymentMethodLabel('VNPAY'), 'VNPAY Sandbox');
  assert.equal(getPaymentMethodLabel(undefined), 'Phương thức thanh toán không xác định');
  const serialized = serializePublicOrder({
    orderCode: 'SL-CONTRACT', status: 'PENDING', createdAt: new Date(), cancelledAt: null,
    subtotal: 1, shippingFee: 0, total: 1, paymentMethod: 'UNKNOWN', paymentStatus: 'PENDING',
    stockRestoredAt: null, orderItems: [], statusHistories: [], paymentAttempts: [],
  });
  assert.equal(serialized.paymentMethod, 'UNKNOWN');
});

test('QueryDR diagnostic metadata captures timeout, HTTP error, invalid JSON, and unverified logs without secrets', async () => {
  const attempt = {
    id: 'attempt-diag',
    orderId: 9,
    txnRef: 'SLDIAG123',
    amount: 5000,
    providerCreatedAt: new Date('2026-10-29T03:00:00.000Z'),
  };

  await assert.rejects(
    () => queryVnpayTransaction(attempt, {
      env: ENV,
      fetchImpl: async () => {
        const err = new Error('The operation timed out');
        err.name = 'TimeoutError';
        throw err;
      },
    }),
    (error) => error.code === 'VNPAY_QUERY_UNAVAILABLE'
      && error.details.errorKind === 'TIMEOUT'
      && error.details.queryHost === 'sandbox.vnpaytest.vn'
      && error.details.httpStatus === null
  );

  await assert.rejects(
    () => queryVnpayTransaction(attempt, {
      env: ENV,
      fetchImpl: async () => ({
        ok: false,
        status: 502,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
      }),
    }),
    (error) => error.code === 'VNPAY_QUERY_UNAVAILABLE'
      && error.details.errorKind === 'HTTP_ERROR'
      && error.details.httpStatus === 502
      && error.details.contentType === 'text/html'
  );

  await assert.rejects(
    () => queryVnpayTransaction(attempt, {
      env: ENV,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        json: async () => { throw new SyntaxError('Unexpected token <'); },
      }),
    }),
    (error) => error.code === 'VNPAY_QUERY_INVALID_JSON'
      && error.details.errorKind === 'INVALID_JSON'
      && error.details.httpStatus === 200
      && error.details.contentType === 'text/html'
  );

  const logs = [];
  const origInfo = console.info;
  console.info = (line) => logs.push(line);
  try {
    const firstAt = new Date('2026-10-29T03:05:00.000Z');
    const db = fakeReconciliationDb({
      id: 'attempt-diag',
      orderId: 9,
      txnRef: 'SLDIAG123',
      amount: 5000,
      status: 'PENDING',
      createdAt: new Date('2026-10-29T03:00:00.000Z'),
      reservationExpiresAt: new Date('2026-10-29T04:00:00.000Z'),
      nextReconcileAt: firstAt,
    });

    await reconcilePaymentAttempt('attempt-diag', {
      now: firstAt,
      env: ENV,
      db,
      queryFn: (target, opts) => queryVnpayTransaction(target, {
        ...opts,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
          json: async () => ({
            vnp_ResponseCode: '91',
            vnp_TransactionStatus: '01',
            vnp_SecureHash: '0'.repeat(128),
          }),
        }),
      }),
    });

    const unverifiedLog = logs.map((l) => JSON.parse(l)).find((l) => l.event === 'query_unverified');
    assert.ok(unverifiedLog);
    assert.equal(unverifiedLog.httpStatus, 200);
    assert.equal(unverifiedLog.contentType, 'application/json');
    assert.equal(unverifiedLog.providerResponseCode, '91');
    assert.equal(unverifiedLog.errorKind, 'SIGNATURE_INVALID');
    assert.equal(logs.join('\n').includes(ENV.VNP_HASH_SECRET), false);
    assert.equal(logs.join('\n').includes('0'.repeat(128)), false);
  } finally {
    console.info = origInfo;
  }
});
