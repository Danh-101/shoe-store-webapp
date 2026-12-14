export function getPaymentMethodLabel(paymentMethod) {
  if (paymentMethod === 'COD') return 'Thanh toán khi nhận hàng (COD)';
  if (paymentMethod === 'VNPAY') return 'VNPAY Sandbox';
  return 'Phương thức thanh toán không xác định';
}

export function getPaymentStatusPresentation(
  paymentStatus,
  { paymentMethod, orderStatus, attemptStatus, canResumePendingAttempt } = {}
) {
  if (paymentStatus === 'PAID') {
    return { label: 'Đã thanh toán', toneClass: 'border-[#bbf7d0] bg-[#f0fdf4] text-[#166534]' };
  }
  if (paymentStatus === 'NOT_REQUIRED') {
    return {
      label: paymentMethod === 'COD' ? 'Thanh toán khi nhận hàng' : 'Không yêu cầu thanh toán trước',
      toneClass: 'border-[#d4d4ce] bg-[#f5f5f3] text-[#525252]',
    };
  }
  if (paymentStatus === 'REFUND_REQUIRED') {
    return { label: 'Cần đối soát / hoàn tiền', toneClass: 'border-[#fecaca] bg-[#fef2f2] text-[#991b1b]' };
  }
  if (paymentStatus === 'FAILED') {
    return { label: 'Thanh toán không thành công', toneClass: 'border-[#fecaca] bg-[#fef2f2] text-[#991b1b]' };
  }
  if (paymentStatus === 'NEEDS_RECONCILIATION') {
    if (orderStatus === 'CANCELLED') {
      return {
        label: 'Chưa xác nhận được kết quả giao dịch',
        toneClass: 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]',
      };
    }
    return { label: 'Đang chờ xác nhận thanh toán', toneClass: 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]' };
  }
  if (paymentStatus === 'PENDING') {
    if (paymentMethod === 'VNPAY' && !canResumePendingAttempt && attemptStatus === 'PENDING') {
      return { label: 'Đang chờ xác nhận thanh toán', toneClass: 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]' };
    }
    return { label: 'Chờ thanh toán', toneClass: 'border-[#fde68a] bg-[#fffbeb] text-[#92400e]' };
  }
  return { label: 'Trạng thái thanh toán không xác định', toneClass: 'border-[#d4d4ce] bg-[#f5f5f3] text-[#525252]' };
}

export function getPaymentCancelReasonLabel(reason) {
  if (reason === 'PAYMENT_DEADLINE_EXPIRED') {
    return 'Đơn hàng đã tự động hủy do hết thời hạn giữ đơn (30 phút).';
  }
  if (reason === 'LATE_PAYMENT') {
    return 'Đơn hàng đã hủy trước khi nhận được xác nhận thanh toán.';
  }
  if (reason === 'USER_CANCELLED_AFTER_PAYMENT_FAILURE') {
    return 'Đơn hàng đã được hủy sau khi giao dịch thanh toán không thành công.';
  }
  return 'Đơn hàng đã được hủy.';
}

export function getPaymentBlockedMessage(blockedReason, { canResume = false, canSwitchToCod = false } = {}) {
  if (blockedReason === 'PAYMENT_RESULT_UNCERTAIN') {
    if (canResume) {
      return 'Phiên thanh toán VNPAY trước vẫn đang chờ kết quả. Bạn có thể tiếp tục phiên hiện tại hoặc kiểm tra trạng thái; chưa thể tạo giao dịch mới hoặc chuyển COD để tránh thanh toán trùng.';
    }
    return 'Đang chờ xác nhận thanh toán từ VNPAY. Tạm khóa thanh toán lại và chuyển COD để tránh thanh toán trùng.';
  }
  if (blockedReason === 'PAYMENT_WINDOW_TOO_SHORT') {
    return canSwitchToCod
      ? 'Thời gian giữ đơn còn dưới 1 phút nên không đủ tạo phiên VNPAY mới. Bạn vẫn có thể chuyển sang COD trước khi hết hạn.'
      : 'Thời gian giữ đơn còn lại không đủ để mở phiên thanh toán mới.';
  }
  if (blockedReason === 'PAYMENT_DEADLINE_EXPIRED') {
    return 'Đã hết thời hạn giữ đơn 30 phút.';
  }
  if (blockedReason === 'PAYMENT_RESERVATION_UNAVAILABLE') {
    return 'Tồn kho giữ cho đơn hàng không còn khả dụng.';
  }
  return '';
}

export function formatCountdownClock(targetIso, nowMs) {
  if (!targetIso) return null;
  const targetMs = new Date(targetIso).getTime();
  if (!Number.isFinite(targetMs)) return null;
  const remainingMs = Math.max(0, targetMs - nowMs);
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return {
    totalSeconds,
    expired: remainingMs <= 0,
    formatted: `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`,
  };
}
