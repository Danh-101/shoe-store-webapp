import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/authContextValue';
import { getPaymentStatus, retryVnpayPayment, switchVnpayPaymentToCod } from '../services/paymentService';
import { clearCart } from '../utils/cartStorage';
import { clearCheckoutIntentSession, getCheckoutIntentSession } from '../utils/checkoutSession';

function formatCountdown(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export default function PaymentResultPage() {
  const [searchParams] = useSearchParams();
  const attemptId = searchParams.get('attempt');
  const { token } = useAuth();
  const [payment, setPayment] = useState(null);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [bankCode, setBankCode] = useState('VNBANK');
  const [clockMs, setClockMs] = useState(() => Date.now());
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

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- synchronize the page with authoritative server payment state.
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    const timer = setInterval(() => setClockMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const handleRetry = async () => {
    const retryAttemptId = payment?.paymentActions?.latestPaymentAttemptId || attemptId;
    if (!retryAttemptId || retrying) return;
    setRetrying(true);
    setError('');
    try {
      const credentials = token ? { token } : { guestToken: guestToken || undefined };
      const next = await retryVnpayPayment(retryAttemptId, bankCode, credentials);
      if (!next.paymentUrl) throw new Error('Không nhận được URL thanh toán.');
      window.location.assign(next.paymentUrl);
    } catch (requestError) {
      setError(requestError.message || 'Không thể thử lại thanh toán.');
      setRetrying(false);
    }
  };

  const handleSwitchToCod = async () => {
    const sourceAttemptId = payment?.paymentActions?.latestPaymentAttemptId || attemptId;
    if (!sourceAttemptId || retrying) return;
    setRetrying(true);
    setError('');
    try {
      const credentials = token ? { token } : { guestToken: guestToken || undefined };
      await switchVnpayPaymentToCod(sourceAttemptId, credentials);
      await refresh();
    } catch (requestError) {
      setError(requestError.message || 'Không thể chuyển sang COD.');
    } finally {
      setRetrying(false);
    }
  };

  const paid = payment?.paymentStatus === 'PAID';
  const cancelled = payment?.orderStatus === 'CANCELLED';
  const canPayNow = payment?.paymentActions?.canPayNow === true;
  const canSwitchToCod = payment?.paymentActions?.canSwitchToCod === true;
  const failed = payment?.attemptStatus === 'FAILED' && !cancelled;
  const remainingSeconds = payment?.gatewayExpiresAt
    ? Math.max(0, Math.ceil((new Date(payment.gatewayExpiresAt).getTime() - clockMs) / 1000))
    : null;

  return (
    <div className="mx-auto max-w-2xl px-4 py-12 sm:py-16">
      <div className="border border-[#e5e5e0] bg-white p-6 shadow-xs sm:p-8">
        <p className="mb-2 text-[11px] font-bold uppercase tracking-widest text-[#991b1b]">VNPAY Sandbox / Test</p>
        <h1 className="text-xl font-black uppercase tracking-tight">
          {paid ? 'Thanh toán đã được xác minh' : cancelled ? 'Đơn đã hủy' : failed ? 'Thanh toán không thành công' : 'Đang chờ xác minh thanh toán'}
        </h1>
        <p className="mt-3 text-sm leading-6 text-[#525252]">
          {paid
            ? 'VNPAY đã xác nhận giao dịch. Đơn hàng có thể tiếp tục được xử lý.'
            : cancelled
              ? 'Đơn này không được tự động hồi sinh. Vui lòng tạo checkout mới nếu vẫn muốn mua hàng.'
              : failed
                ? 'Provider đã xác nhận giao dịch thất bại. Bạn có thể thử lại trong thời hạn của đơn.'
                : 'Không đóng trang nếu bạn đang chờ. STEP/LAB chỉ hiển thị thành công sau khi backend xác minh IPN hoặc QueryDR.'}
        </p>

        {remainingSeconds !== null && !paid && !cancelled && !failed && (
          <p className="mt-4 text-xs font-bold text-[#525252]">
            {remainingSeconds > 0
              ? `Thời gian còn lại tại cổng: ${formatCountdown(remainingSeconds)}`
              : 'Đã hết thời gian tại cổng — STEP/LAB vẫn đang đối soát kết quả.'}
          </p>
        )}

        {payment?.paymentDeadlineAt && !paid && !cancelled && (
          <p className="mt-2 text-xs font-bold text-[#525252]">
            Giữ đơn đến: {new Date(payment.paymentDeadlineAt).toLocaleString('vi-VN')}
          </p>
        )}

        {payment && (
          <dl className="mt-6 grid gap-3 border-y border-[#e5e5e0] py-5 text-xs sm:grid-cols-2">
            <div><dt className="text-[#737373]">Mã đơn</dt><dd className="mt-1 font-bold">{payment.orderCode}</dd></div>
            <div><dt className="text-[#737373]">Trạng thái</dt><dd className="mt-1 font-bold">{payment.paymentStatus}</dd></div>
            <div><dt className="text-[#737373]">Số tiền</dt><dd className="mt-1 font-bold">{Number(payment.amount).toLocaleString('vi-VN')} VND</dd></div>
            <div><dt className="text-[#737373]">Hết hạn gateway</dt><dd className="mt-1 font-bold">{new Date(payment.gatewayExpiresAt).toLocaleString('vi-VN')}</dd></div>
          </dl>
        )}

        {error && <p role="alert" className="mt-4 border border-[#fecaca] bg-[#fef2f2] p-3 text-xs text-[#991b1b]">{error}</p>}

        <div className="mt-6 flex flex-col gap-3 sm:flex-row">
          {canPayNow && (
            <select value={bankCode} onChange={(event) => setBankCode(event.target.value)} disabled={retrying} className="min-h-11 border border-[#d4d4ce] px-3 text-xs font-bold">
              <option value="VNBANK">Thẻ nội địa (NCB Sandbox)</option>
              <option value="VNPAYQR">VNPAY QR</option>
            </select>
          )}
          {canPayNow && (
            <button type="button" onClick={handleRetry} disabled={retrying} className="min-h-11 bg-[#121212] px-5 text-xs font-bold uppercase tracking-wider text-white disabled:opacity-50">
              {retrying ? 'Đang tạo giao dịch...' : 'Thử lại VNPAY'}
            </button>
          )}
          {canSwitchToCod && (
            <button type="button" onClick={handleSwitchToCod} disabled={retrying} className="min-h-11 border border-[#121212] px-5 text-xs font-bold uppercase tracking-wider disabled:opacity-50">
              Chuyển sang COD
            </button>
          )}
          {!paid && !cancelled && !failed && (
            <button type="button" onClick={() => void refresh()} className="min-h-11 border border-[#121212] px-5 text-xs font-bold uppercase tracking-wider">Kiểm tra lại</button>
          )}
          <Link to={token ? '/account/orders' : '/order-lookup'} className="flex min-h-11 items-center justify-center border border-[#d4d4ce] px-5 text-xs font-bold uppercase tracking-wider">
            Xem đơn hàng
          </Link>
        </div>
      </div>
    </div>
  );
}
