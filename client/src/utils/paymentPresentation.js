export function getPaymentMethodLabel(paymentMethod) {
  if (paymentMethod === 'COD') return 'Thanh toán khi nhận hàng (COD)';
  if (paymentMethod === 'VNPAY') return 'VNPAY Sandbox';
  return 'Phương thức thanh toán không xác định';
}
