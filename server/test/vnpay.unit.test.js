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

const ENV = {
  VNP_ENVIRONMENT: 'SANDBOX',
  VNP_TMN_CODE: 'TESTVNP1',
  VNP_HASH_SECRET: 'unit-test-vnpay-secret',
  VNP_SANDBOX_URL: 'https://sandbox.vnpaytest.vn/paymentv2/vpcpay.html',
  // Candidate QueryDR endpoint only. Unit tests never call the live provider.
  VNP_QUERYDR_URL: 'https://sandbox.vnpaytest.vn/merchant_webapi/api/transaction',
  PUBLIC_BASE_URL: 'https://public.example.test',
  APP_BASE_URL: 'http://localhost:5173',
  VNP_EXPIRE_SECONDS: '300',
};

function fakeReconciliationDb(seed) {
  const state = { reconcileCount: 0, lastReconciledAt: null, ...seed };
  const auditEvents = [];
  return {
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
      async updateMany({ data }) {
        state.orderPaymentStatus = data.paymentStatus;
        return { count: 1 };
      },
    },
  };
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
    orderInfo: 'Thanh toan don hang SL-1', createdAt, expiresAt,
  }, ENV);
  assert.equal(getVnpayConfig(ENV).expireSeconds, 300);
  assert.equal(expiresAt.getTime() - createdAt.getTime(), 300_000);
  assert.equal(built.params.vnp_Amount, '1806000');
  assert.equal(built.params.vnp_CreateDate, '20261029100000');
  assert.equal(built.params.vnp_ExpireDate, '20261029100500');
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
  assert.equal(early.reason, 'QUERYDR_MIN_INTERVAL');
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
