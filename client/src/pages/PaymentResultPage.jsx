import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/authContextValue';
import {
  getPaymentStatus,
  resumeVnpayPayment,
  retryVnpayPayment,
  switchVnpayPaymentToCod,
} from '../services/paymentService';
import { clearCart } from '../utils/cartStorage';
import { clearCheckoutIntentSession, getCheckoutIntentSession } from '../utils/checkoutSession';
import {
  formatCountdownClock,
  getPaymentBlockedMessage,
  getPaymentCancelReasonLabel,
  getPaymentStatusPresentation,
} from '../utils/paymentPresentation';

export default function PaymentResultPage() {
  const [searchParams] = useSearchParams();
  const attemptId = searchParams.get('attempt');
  const { token } = useAuth();
  const [payment, setPayment] = useState(null);
  const [error, setError] = useState('');
  const [mutating, setMutating] = useState(false);
  const [bankCode, setBankCode] = useState('VNBANK');
  const [clockMs, setClockMs] = useState(() => Date.now());
  const expiredSyncRef = useRef(new Set());
  const guestToken = getCheckoutIntentSession()?.guestToken || null;

  const refresh = useCallback(async () => {
    if (!attemptId) {
      setError('Không có mã giao dịch hợp lệ.');
      return;
    }
    try {
      const credentials = token ? { token } : { guestToken: guestToken || undefined };
      const result = await getPaymentStatus(attemptId, credentials);
      setPayment(result);
      setError('');
      if (result.paymentStatus === 'PAID') {
        clearCart();
        clearCheckoutIntentSession();
      }
    } catch (requestError) {
      setError(requestError.message || 'Không thể kiểm tra trạng thái thanh toán.');
    }
  }, [attemptId, guestToken, token]);

  const paid = payment?.paymentStatus === 'PAID';
  const switchedToCod = payment?.paymentStatus === 'NOT_REQUIRED';
  const cancelled = payment?.orderStatus === 'CANCELLED';
  const failed = payment?.attemptStatus === 'FAILED' && !cancelled && !switchedToCod;
  const shouldPoll = Boolean(attemptId) && !paid && !cancelled && !failed && !switchedToCod;

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- synchronize the page with authoritative server payment state.
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!shouldPoll) return undefined;
    const pollTimer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(pollTimer);
  }, [refresh, shouldPoll]);

  useEffect(() => {
    if (!shouldPoll) return undefined;
    const clockTimer = setInterval(() => setClockMs(Date.now()), 1000);
    return () => clearInterval(clockTimer);
  }, [shouldPoll]);

  const actions = payment?.paymentActions;
  const gatewayExpiresIso = actions?.gatewayExpiresAt || payment?.gatewayExpiresAt || null;
  const orderDeadlineIso = actions?.paymentDeadlineAt || payment?.paymentDeadlineAt || null;
  const gatewayClock = formatCountdownClock(gatewayExpiresIso, clockMs);
  const orderDeadlineClock = formatCountdownClock(orderDeadlineIso, clockMs);

  useEffect(() => {
    if (!shouldPoll || !payment) return;
    const gwKey = gatewayExpiresIso ? `gw:${payment.paymentAttemptId}:${gatewayExpiresIso}` : null;
    const ordKey = orderDeadlineIso ? `ord:${payment.orderCode}:${orderDeadlineIso}` : null;

    if (gatewayClock?.expired && gwKey && !expiredSyncRef.current.has(gwKey)) {
      expiredSyncRef.current.add(gwKey);
      void refresh();
    }
    if (orderDeadlineClock?.expired && ordKey && !expiredSyncRef.current.has(ordKey)) {
      expiredSyncRef.current.add(ordKey);
      void refresh();
    }
  }, [
    gatewayClock?.expired,
    gatewayExpiresIso,
    orderDeadlineClock?.expired,
    orderDeadlineIso,
    payment,
    refresh,
    shouldPoll,
  ]);

  const handleResume = async () => {
    const targetAttemptId = actions?.latestPaymentAttemptId || attemptId;
    if (!targetAttemptId || mutating) return;
    setMutating(true);
    setError('');
    try {
      const credentials = token ? { token } : { guestToken: guestToken || undefined };
      const next = await resumeVnpayPayment(targetAttemptId, credentials);
      if (!next.paymentUrl) throw new Error('Không nhận được URL thanh toán.');
      window.location.assign(next.paymentUrl);
    } catch (requestError) {
      setError(requestError.message || 'Không thể mở lại phiên thanh toán VNPAY.');
      setMutating(false);
      void refresh();
    }
  };

  const handleRetry = async () => {
    const retryAttemptId = actions?.latestPaymentAttemptId || attemptId;
    if (!retryAttemptId || mutating) return;
    setMutating(true);
    setError('');
    try {
      const credentials = token ? { token } : { guestToken: guestToken || undefined };
      const next = await retryVnpayPayment(retryAttemptId, bankCode, credentials);
      if (!next.paymentUrl) throw new Error('Không nhận được URL thanh toán.');
      window.location.assign(next.paymentUrl);
    } catch (requestError) {
      setError(requestError.message || 'Không thể thử lại thanh toán.');
      setMutating(false);
      void refresh();
    }
  };

  const handleSwitchToCod = async () => {
    const sourceAttemptId = actions?.latestPaymentAttemptId || attemptId;
    if (!sourceAttemptId || mutating) return;
    setMutating(true);
    setError('');
    try {
      const credentials = token ? { token } : { guestToken: guestToken || undefined };
      await switchVnpayPaymentToCod(sourceAttemptId, credentials);
      await refresh();
    } catch (requestError) {
      setError(requestError.message || 'Không thể chuyển sang COD.');
      void refresh();
    } finally {
      setMutating(false);
    }
  };

  const canResumePendingAttempt = Boolean(
    actions?.canResumePendingAttempt && !gatewayClock?.expired && !orderDeadlineClock?.expired
  );
  const canPayNow = Boolean(actions?.canPayNow && !orderDeadlineClock?.expired);
  const canSwitchToCod = Boolean(actions?.canSwitchToCod && !orderDeadlineClock?.expired);
  const statusPresentation = payment
    ? getPaymentStatusPresentation(payment.paymentStatus, {
        paymentMethod: switchedToCod ? 'COD' : 'VNPAY',
        orderStatus: payment.orderStatus,
        attemptStatus: payment.attemptStatus,
        canResumePendingAttempt,
      })
    : null;
  const blockedMessage = !canPayNow && !paid && !cancelled && !switchedToCod
    ? getPaymentBlockedMessage(actions?.blockedReason, {
        canResume: canResumePendingAttempt,
        canSwitchToCod,
      })
    : '';
  const needsCheckMoney = cancelled && ['NEEDS_RECONCILIATION', 'REFUND_REQUIRED'].includes(payment?.paymentStatus);

  const heading = paid
    ? 'Thanh toán đã được xác minh'
    : switchedToCod
      ? 'Đã chuyển sang thanh toán khi nhận hàng (COD)'
      : cancelled
        ? 'Đơn hàng đã hủy'
        : failed
          ? 'Thanh toán không thành công'
          : canResumePendingAttempt
            ? 'Chờ thanh toán VNPAY'
            : 'Đang chờ xác nhận thanh toán';

  const summaryText = paid
    ? 'VNPAY đã xác nhận giao dịch qua IPN. Đơn hàng đang được chuẩn bị xử lý.'
    : switchedToCod
      ? 'Đơn hàng giữ nguyên sản phẩm và tồn kho đã đặt trước đó.'
      : cancelled
        ? getPaymentCancelReasonLabel(payment?.paymentCancelReason)
        : failed
          ? 'Cổng thanh toán đã xác nhận giao dịch thất bại. Bạn có thể chọn thanh toán lại hoặc chuyển sang COD trong thời hạn giữ đơn.'
          : canResumePendingAttempt
            ? 'Phiên VNPAY hiện tại vẫn còn hiệu lực. Bạn có thể tiếp tục thanh toán trên cùng giao dịch hoặc kiểm tra trạng thái.'
            : 'Chưa nhận được kết quả cuối cùng từ VNPAY. STEP/LAB chỉ xác nhận thành công sau khi backend nhận IPN hợp lệ.';

  return (
    <div className="mx-auto max-w-2xl px-4 py-12 sm:py-16">
      <div className="border border-[#e5e5e0] bg-white p-6 shadow-xs sm:p-8">
        <p className="mb-2 text-[11px] font-bold uppercase tracking-widest text-[#991b1b]">VNPAY Sandbox</p>
        <h1 className="text-xl font-black uppercase tracking-tight">{heading}</h1>
        <p className="mt-3 text-sm leading-6 text-[#525252]">{summaryText}</p>

        {!paid && !cancelled && !switchedToCod && (
          <div className="mt-4 space-y-1.5 text-xs text-[#525252]">
            {canResumePendingAttempt && gatewayClock && (
              <p>
                Thời gian phiên VNPAY còn lại:{' '}
                <strong className="font-mono text-[#121212]">{gatewayClock.formatted}</strong>
              </p>
            )}
            {orderDeadlineClock && (
              <p>
                {orderDeadlineClock.expired ? (
                  <span className="font-bold text-[#991b1b]">Đã hết thời gian giữ đơn — đang cập nhật trạng thái...</span>
                ) : (
                  <>
                    Thời gian giữ đơn còn lại:{' '}
                    <strong className="font-mono text-[#121212]">{orderDeadlineClock.formatted}</strong>
                    {orderDeadlineIso && (
                      <span className="ml-2 text-[#737373]">
                        (đến {new Date(orderDeadlineIso).toLocaleTimeString('vi-VN')})
                      </span>
                    )}
                  </>
                )}
              </p>
            )}
          </div>
        )}

        {blockedMessage && (
          <p className="mt-4 border border-[#e5e5e0] bg-[#f8f8f6] p-3 text-xs leading-5 text-[#525252]">
            {blockedMessage}
          </p>
        )}

        {needsCheckMoney && (
          <p className="mt-4 border border-[#fde68a] bg-[#fffbeb] p-3 text-xs leading-5 font-medium text-[#92400e]">
            Giao dịch trước chưa có xác nhận cuối cùng. Nếu tài khoản của bạn đã bị trừ tiền, vui lòng kiểm tra sao kê và liên hệ hỗ trợ STEP/LAB trước khi tạo đơn mới.
          </p>
        )}

        {payment && (
          <dl className="mt-6 grid gap-3 border-y border-[#e5e5e0] py-5 text-xs sm:grid-cols-2">
            <div><dt className="text-[#737373]">Mã đơn</dt><dd className="mt-1 font-mono font-bold">{payment.orderCode}</dd></div>
            <div>
              <dt className="text-[#737373]">Trạng thái thanh toán</dt>
              <dd className="mt-1">
                <span className={`inline-flex border px-2 py-0.5 text-[11px] font-bold ${statusPresentation?.toneClass}`}>
                  {statusPresentation?.label}
                </span>
              </dd>
            </div>
            <div><dt className="text-[#737373]">Số tiền</dt><dd className="mt-1 font-bold">{Number(payment.amount).toLocaleString('vi-VN')} VND</dd></div>
            {!paid && !cancelled && !switchedToCod && gatewayExpiresIso && (
              <div><dt className="text-[#737373]">Hết hạn phiên VNPAY</dt><dd className="mt-1 font-bold">{new Date(gatewayExpiresIso).toLocaleString('vi-VN')}</dd></div>
            )}
          </dl>
        )}

        {error && <p role="alert" className="mt-4 border border-[#fecaca] bg-[#fef2f2] p-3 text-xs text-[#991b1b]">{error}</p>}

        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:flex-wrap">
          {canResumePendingAttempt && (
            <button
              type="button"
              onClick={handleResume}
              disabled={mutating}
              className="min-h-11 bg-[#121212] px-5 text-xs font-bold uppercase tracking-wider text-white hover:bg-[#991b1b] disabled:opacity-50"
            >
              {mutating ? 'Đang mở VNPAY...' : 'Tiếp tục thanh toán'}
            </button>
          )}
          {canPayNow && (
            <select
              value={bankCode}
              onChange={(event) => setBankCode(event.target.value)}
              disabled={mutating}
              className="min-h-11 border border-[#d4d4ce] px-3 text-xs font-bold"
            >
              <option value="VNBANK">Thẻ nội địa (NCB Sandbox)</option>
              <option value="VNPAYQR">VNPAY QR</option>
            </select>
          )}
          {canPayNow && (
            <button
              type="button"
              onClick={handleRetry}
              disabled={mutating}
              className="min-h-11 bg-[#121212] px-5 text-xs font-bold uppercase tracking-wider text-white hover:bg-[#991b1b] disabled:opacity-50"
            >
              {mutating ? 'Đang tạo giao dịch...' : 'Thử lại VNPAY'}
            </button>
          )}
          {canSwitchToCod && (
            <button
              type="button"
              onClick={handleSwitchToCod}
              disabled={mutating}
              className="min-h-11 border border-[#121212] px-5 text-xs font-bold uppercase tracking-wider hover:bg-[#121212] hover:text-white disabled:opacity-50"
            >
              Chuyển sang COD
            </button>
          )}
          {!paid && !cancelled && !failed && !switchedToCod && (
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={mutating}
              className="min-h-11 border border-[#121212] px-5 text-xs font-bold uppercase tracking-wider hover:bg-[#121212] hover:text-white disabled:opacity-50"
            >
              Kiểm tra thanh toán
            </button>
          )}
          {cancelled && (
            <Link
              to="/products"
              className="flex min-h-11 items-center justify-center bg-[#121212] px-5 text-xs font-bold uppercase tracking-wider text-white hover:bg-[#991b1b]"
            >
              Tiếp tục mua sắm
            </Link>
          )}
          <Link
            to={token ? '/account/orders' : '/order-lookup'}
            className="flex min-h-11 items-center justify-center border border-[#d4d4ce] px-5 text-xs font-bold uppercase tracking-wider hover:border-[#121212]"
          >
            Xem đơn hàng
          </Link>
        </div>
      </div>
    </div>
  );
}
