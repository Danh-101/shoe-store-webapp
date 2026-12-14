import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { getVnpayConfig } from '../src/config/vnpay.js';
import {
  canonicalizeVnpayParams,
  signVnpayParams,
  verifyVnpayParams,
} from '../src/utils/vnpay-signature.js';
import { buildVnpayPaymentUrl } from '../src/services/vnpay-gateway.service.js';
import {
  gatewayExpiryForAttempt,
  initialPaymentDeadline,
  parseVnpayBankCode,
  paymentActionsForOrder,
} from '../src/services/payment-policy.service.js';
import { getPaymentMethodLabel, getPaymentStatusPresentation } from '../../client/src/utils/paymentPresentation.js';
import { serializePublicOrder } from '../src/services/order.service.js';

const ENV = {
  VNP_ENVIRONMENT: 'SANDBOX',
  VNP_TMN_CODE: 'TESTVNP1',
  VNP_HASH_SECRET: 'unit-test-vnpay-secret',
  VNP_SANDBOX_URL: 'https://sandbox.vnpaytest.vn/paymentv2/vpcpay.html',
  PUBLIC_BASE_URL: 'https://public.example.test',
  APP_BASE_URL: 'http://localhost:5173',
  VNP_EXPIRE_SECONDS: '900',
};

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

test('HMAC implementation matches independent Node crypto calculation', () => {
  const params = { vnp_TmnCode: 'TESTVNP1', vnp_TxnRef: 'ABC', vnp_Amount: '500000' };
  const canonical = canonicalizeVnpayParams(params);
  const independent = createHmac('sha512', ENV.VNP_HASH_SECRET).update(canonical, 'utf8').digest('hex');
  assert.equal(signVnpayParams(params, ENV.VNP_HASH_SECRET), independent);
});

test('missing VNPAY credentials fail closed without requiring QueryDR URL', () => {
  assert.throws(
    () => buildVnpayPaymentUrl({ txnRef: 'A', amountVnd: 1, ipAddress: '127.0.0.1', orderInfo: 'A', createdAt: new Date(), expiresAt: new Date() }, {}),
    (error) => error.code === 'VNPAY_NOT_CONFIGURED'
  );
  assert.equal(getVnpayConfig(ENV).environment, 'SANDBOX');
});

test('B3.25 policy fixes Order deadline at 1800s, caps attempts at 900s, and rejects short retry windows', () => {
  const createdAt = new Date('2026-12-13T12:00:00.000Z');
  const deadline = initialPaymentDeadline(createdAt);
  assert.equal(deadline.getTime() - createdAt.getTime(), 1_800_000);
  assert.equal(gatewayExpiryForAttempt(createdAt, deadline, 900).getTime() - createdAt.getTime(), 900_000);
  const retryAt = new Date(createdAt.getTime() + 1_500_000);
  assert.equal(gatewayExpiryForAttempt(retryAt, deadline, 900).getTime(), deadline.getTime());
  assert.throws(
    () => gatewayExpiryForAttempt(new Date(deadline.getTime() - 30_000), deadline, 900),
    (error) => error.code === 'PAYMENT_WINDOW_TOO_SHORT'
  );
  assert.throws(
    () => gatewayExpiryForAttempt(deadline, deadline, 900),
    (error) => error.code === 'PAYMENT_DEADLINE_EXPIRED'
  );
});

test('B3.25 paymentActions separates PENDING resume from verified-failure retry and COD', () => {
  const deadline = new Date('2026-12-13T12:30:00.000Z');
  const order = {
    status: 'PENDING', paymentMethod: 'VNPAY', paymentStatus: 'PENDING',
    paymentDeadlineAt: deadline, appliedPaymentAttemptId: null,
  };
  const now = new Date('2026-12-13T12:10:00.000Z');
  const activePending = paymentActionsForOrder(
    order,
    { id: 'pending-1', status: 'PENDING', gatewayExpiresAt: new Date('2026-12-13T12:15:00.000Z') },
    now
  );
  assert.equal(activePending.canResumePendingAttempt, true);
  assert.equal(activePending.canPayNow, false);
  assert.equal(activePending.canSwitchToCod, false);
  assert.equal(activePending.blockedReason, 'PAYMENT_RESULT_UNCERTAIN');

  const expiredPending = paymentActionsForOrder(
    order,
    { id: 'pending-1', status: 'PENDING', gatewayExpiresAt: now },
    now
  );
  assert.equal(expiredPending.canResumePendingAttempt, false);
  assert.equal(expiredPending.canPayNow, false);
  assert.equal(expiredPending.blockedReason, 'PAYMENT_RESULT_UNCERTAIN');

  const uncertain = paymentActionsForOrder(order, { id: 'uncertain-1', status: 'NEEDS_RECONCILIATION' }, now);
  assert.equal(uncertain.canResumePendingAttempt, false);
  assert.equal(uncertain.canPayNow, false);
  assert.equal(uncertain.blockedReason, 'PAYMENT_RESULT_UNCERTAIN');

  const failed = paymentActionsForOrder({ ...order, paymentStatus: 'FAILED' }, { id: 'failed-1', status: 'FAILED' }, now);
  assert.equal(failed.canResumePendingAttempt, false);
  assert.equal(failed.canPayNow, true);
  assert.equal(failed.canSwitchToCod, true);

  const shortWindow = paymentActionsForOrder(
    { ...order, paymentStatus: 'FAILED' },
    { id: 'failed-1', status: 'FAILED' },
    new Date(deadline.getTime() - 30_000)
  );
  assert.equal(shortWindow.canPayNow, false);
  assert.equal(shortWindow.canSwitchToCod, true);
  assert.equal(shortWindow.blockedReason, 'PAYMENT_WINDOW_TOO_SHORT');

  assert.equal(paymentActionsForOrder(order, { id: 'failed-1', status: 'FAILED' }, deadline).canPayNow, false);
  const released = paymentActionsForOrder(
    { ...order, paymentStatus: 'FAILED', stockReservations: [{ state: 'RELEASED' }] },
    { id: 'failed-1', status: 'FAILED' },
    now
  );
  assert.equal(released.canPayNow, false);
  assert.equal(released.blockedReason, 'PAYMENT_RESERVATION_UNAVAILABLE');
});

test('B3.25 bank code and payment presentation helpers follow strict Vietnamese contracts', () => {
  assert.equal(parseVnpayBankCode('VNBANK'), 'VNBANK');
  assert.equal(parseVnpayBankCode('VNPAYQR'), 'VNPAYQR');
  assert.throws(() => parseVnpayBankCode('NCB'), (error) => error.code === 'VNPAY_BANK_CODE_INVALID');
  assert.equal(getPaymentMethodLabel('COD'), 'Thanh toán khi nhận hàng (COD)');
  assert.equal(getPaymentMethodLabel('VNPAY'), 'VNPAY Sandbox');
  assert.equal(getPaymentMethodLabel(undefined), 'Phương thức thanh toán không xác định');
  assert.equal(getPaymentStatusPresentation('PAID').label, 'Đã thanh toán');
  assert.equal(getPaymentStatusPresentation('FAILED').label, 'Thanh toán không thành công');
  assert.equal(getPaymentStatusPresentation('REFUND_REQUIRED').label, 'Cần đối soát / hoàn tiền');
  assert.equal(
    getPaymentStatusPresentation('NEEDS_RECONCILIATION', { orderStatus: 'PENDING' }).label,
    'Đang chờ xác nhận thanh toán'
  );
  const serialized = serializePublicOrder({
    orderCode: 'SL-CONTRACT', status: 'PENDING', createdAt: new Date(), cancelledAt: null,
    subtotal: 1, shippingFee: 0, total: 1, paymentMethod: 'UNKNOWN', paymentStatus: 'PENDING',
    stockRestoredAt: null, orderItems: [], statusHistories: [], paymentAttempts: [],
  });
  assert.equal(serialized.paymentMethod, 'UNKNOWN');
});
