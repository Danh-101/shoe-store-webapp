-- Extend the existing B1/B2 invariant without changing any stored Order.
ALTER TABLE "orders" DROP CONSTRAINT "chk_orders_payment_method";
ALTER TABLE "orders"
  ADD CONSTRAINT "chk_orders_payment_method"
  CHECK ("payment_method" IN ('COD', 'VNPAY'));
