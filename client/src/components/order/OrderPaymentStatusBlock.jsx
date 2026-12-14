import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { resumeVnpayPayment } from '../../services/paymentService';
import {
  formatCountdownClock,
  getPaymentBlockedMessage,
  getPaymentCancelReasonLabel,
  getPaymentStatusPresentation,
} from '../../utils/paymentPresentation';

export default function OrderPaymentStatusBlock({
  order,
  compact = false,
  onExpired,
  resumeToken = null,
  showCancelReason = true,
  showShopAgainLink = true,
}) {
  const actions = order?.paymentActions;
  const isVnpay = order?.paymentMethod === 'VNPAY';
  const isPendingOrder = isVnpay && order?.status === 'PENDING' && order?.paymentStatus !== 'PAID';
  const isCancelledVnpay = isVnpay && order?.status === 'CANCELLED';
  const orderDeadlineIso = actions?.paymentDeadlineAt || order?.paymentDeadlineAt || null;
  const gatewayExpiresIso = actions?.gatewayExpiresAt || null;
  const hasActiveClock = Boolean(isPendingOrder && (orderDeadlineIso || gatewayExpiresIso));

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState('');
  const notifiedKeysRef = useRef(new Set());

  useEffect(() => {
    if (!hasActiveClock) return undefined;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasActiveClock]);

  const orderDeadlineClock = isPendingOrder ? formatCountdownClock(orderDeadlineIso, nowMs) : null;
  const gatewayClock = isPendingOrder ? formatCountdownClock(gatewayExpiresIso, nowMs) : null;

  useEffect(() => {
    if (!isPendingOrder || typeof onExpired !== 'function') return;
    const gatewayKey = gatewayExpiresIso ? `gw:${order.orderCode}:${gatewayExpiresIso}` : null;
    const orderKey = orderDeadlineIso ? `ord:${order.orderCode}:${orderDeadlineIso}` : null;

    if (gatewayClock?.expired && gatewayKey && !notifiedKeysRef.current.has(gatewayKey)) {
      notifiedKeysRef.current.add(gatewayKey);
      onExpired();
    }
    if (orderDeadlineClock?.expired && orderKey && !notifiedKeysRef.current.has(orderKey)) {
      notifiedKeysRef.current.add(orderKey);
      onExpired();
    }
  }, [
    gatewayClock?.expired,
    gatewayExpiresIso,
    isPendingOrder,
    onExpired,
    order?.orderCode,
    orderDeadlineClock?.expired,
    orderDeadlineIso,
  ]);

  if (!isVnpay) return null;

  const canResumeNow = Boolean(actions?.canResumePendingAttempt && !gatewayClock?.expired && !orderDeadlineClock?.expired);
  const canPayNow = Boolean(actions?.canPayNow && !orderDeadlineClock?.expired);
  const canSwitchToCod = Boolean(actions?.canSwitchToCod && !orderDeadlineClock?.expired);
  const attemptId = actions?.latestPaymentAttemptId || null;

  const statusPresentation = getPaymentStatusPresentation(order.paymentStatus, {
    paymentMethod: order.paymentMethod,
    orderStatus: order.status,
    attemptStatus: actions?.latestAttemptStatus,
    canResumePendingAttempt: canResumeNow,
  });

  const handleResume = async () => {
    if (!attemptId || !resumeToken || resuming) return;
    setResuming(true);
    setResumeError('');
    try {
      const next = await resumeVnpayPayment(attemptId, { token: resumeToken });
      if (!next?.paymentUrl) throw new Error('Không nhận được liên kết thanh toán.');
      window.location.assign(next.paymentUrl);
    } catch (error) {
      setResumeError(error.message || 'Không thể mở lại phiên thanh toán VNPAY lúc này.');
      setResuming(false);
      if (typeof onExpired === 'function') onExpired();
    }
  };

  if (order.paymentStatus === 'PAID') {
    return (
      <div className={compact ? 'mt-2' : 'mt-3'}>
        <span className={`inline-flex border px-2 py-0.5 text-[11px] font-bold ${statusPresentation.toneClass}`}>
          {statusPresentation.label}
        </span>
      </div>
    );
  }

  if (isCancelledVnpay) {
    const needsCheckMoney = ['NEEDS_RECONCILIATION', 'REFUND_REQUIRED'].includes(order.paymentStatus);
    return (
      <div className={`${compact ? 'mt-2 space-y-2' : 'mt-3 space-y-2.5'} text-[11px]`}>
        <span className={`inline-flex border px-2 py-0.5 font-bold ${statusPresentation.toneClass}`}>
          {statusPresentation.label}
        </span>
        {showCancelReason && (
          <p className="text-[#525252]">{getPaymentCancelReasonLabel(order.paymentCancelReason)}</p>
        )}
        {needsCheckMoney && (
          <p className="border border-[#fde68a] bg-[#fffbeb] p-2.5 font-medium text-[#92400e]">
            Giao dịch trước chưa có xác nhận cuối cùng. Nếu tài khoản đã bị trừ tiền, vui lòng kiểm tra sao kê và liên hệ hỗ trợ STEP/LAB trước khi đặt đơn mới.
          </p>
        )}
        {showShopAgainLink && (
          <Link
            to="/products"
            className="inline-flex min-h-[38px] items-center justify-center border border-[#121212] px-4 text-[11px] font-bold uppercase tracking-wider text-[#121212] hover:bg-[#121212] hover:text-white"
          >
            Tiếp tục mua sắm
          </Link>
        )}
      </div>
    );
  }

  if (!isPendingOrder) return null;

  const blockedMessage = !canPayNow
    ? getPaymentBlockedMessage(actions?.blockedReason, {
        canResume: canResumeNow,
        canSwitchToCod,
      })
    : '';

  return (
    <div className={`${compact ? 'mt-3 space-y-2.5 border-t border-[#eeeeea] pt-3' : 'mt-4 space-y-3 border-t border-[#eeeeea] pt-4'} text-xs`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-flex border px-2 py-0.5 text-[11px] font-bold ${statusPresentation.toneClass}`}>
          {statusPresentation.label}
        </span>
      </div>

      <div className="space-y-1 text-[11px] text-[#525252]">
        {canResumeNow && gatewayClock && (
          <p>
            Phiên VNPAY còn lại:{' '}
            <strong className="font-mono text-[#121212]">{gatewayClock.formatted}</strong>
          </p>
        )}
        {orderDeadlineClock && (
          <p>
            {orderDeadlineClock.expired ? (
              <span className="font-bold text-[#991b1b]">Đã hết thời gian giữ đơn — đang cập nhật trạng thái...</span>
            ) : (
              <>
                Giữ đơn còn lại:{' '}
                <strong className="font-mono text-[#121212]">{orderDeadlineClock.formatted}</strong>
              </>
            )}
          </p>
        )}
      </div>

      {blockedMessage && (
        <p className="border border-[#e5e5e0] bg-[#f8f8f6] p-2.5 text-[11px] leading-relaxed text-[#525252]">
          {blockedMessage}
        </p>
      )}

      {resumeError && (
        <p role="alert" className="border border-[#fecaca] bg-[#fef2f2] p-2.5 text-[11px] font-bold text-[#991b1b]">
          {resumeError}
        </p>
      )}

      {attemptId && !orderDeadlineClock?.expired && (
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {canPayNow && (
            <Link
              to={`/payment-result?attempt=${encodeURIComponent(attemptId)}`}
              className="inline-flex min-h-[42px] items-center justify-center bg-[#121212] px-4 text-xs font-extrabold uppercase tracking-wider text-white hover:bg-[#991b1b]"
            >
              Thanh toán ngay
            </Link>
          )}
          {!canPayNow && canSwitchToCod && (
            <Link
              to={`/payment-result?attempt=${encodeURIComponent(attemptId)}`}
              className="inline-flex min-h-[42px] items-center justify-center bg-[#121212] px-4 text-xs font-extrabold uppercase tracking-wider text-white hover:bg-[#991b1b]"
            >
              Chuyển sang COD
            </Link>
          )}
          {canResumeNow && resumeToken && (
            <button
              type="button"
              onClick={handleResume}
              disabled={resuming}
              className="inline-flex min-h-[42px] items-center justify-center bg-[#121212] px-4 text-xs font-extrabold uppercase tracking-wider text-white hover:bg-[#991b1b] disabled:opacity-50"
            >
              {resuming ? 'Đang mở VNPAY...' : 'Tiếp tục thanh toán'}
            </button>
          )}
          {!canPayNow && (
            <Link
              to={`/payment-result?attempt=${encodeURIComponent(attemptId)}`}
              className="inline-flex min-h-[42px] items-center justify-center border border-[#121212] px-4 text-xs font-extrabold uppercase tracking-wider text-[#121212] hover:bg-[#121212] hover:text-white"
            >
              {canResumeNow && !resumeToken ? 'Tiếp tục / Kiểm tra thanh toán' : 'Kiểm tra thanh toán'}
            </Link>
          )}
        </div>
      )}
    </div>
  );
}
