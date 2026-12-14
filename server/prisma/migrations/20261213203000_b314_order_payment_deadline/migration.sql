-- B3.14 makes the stock hold an Order-level deadline. Existing VNPAY Orders
-- keep their current reservation deadline so this migration never extends a
-- live or expired payment window retroactively.
ALTER TABLE "orders" ADD COLUMN "payment_deadline_at" TIMESTAMPTZ;

UPDATE "orders" AS o
SET "payment_deadline_at" = COALESCE(
  (
    SELECT MAX(sr."expires_at")
    FROM "stock_reservations" sr
    JOIN "payment_attempts" pa ON pa."id" = sr."payment_attempt_id"
    WHERE pa."order_id" = o."id"
  ),
  o."created_at"
)
WHERE o."payment_method" = 'VNPAY';

ALTER TABLE "payment_attempts" ADD COLUMN "bank_code" VARCHAR(20);

ALTER TABLE "stock_reservations" ADD COLUMN "order_id" INTEGER;
UPDATE "stock_reservations" sr
SET "order_id" = pa."order_id"
FROM "payment_attempts" pa
WHERE pa."id" = sr."payment_attempt_id";
ALTER TABLE "stock_reservations" ALTER COLUMN "order_id" SET NOT NULL;

ALTER TABLE "orders"
  ADD CONSTRAINT "orders_vnpay_deadline_required"
  CHECK ("payment_method" <> 'VNPAY' OR "payment_deadline_at" IS NOT NULL);

ALTER TABLE "payment_attempts"
  ADD CONSTRAINT "payment_attempts_bank_code_allowed"
  CHECK ("bank_code" IS NULL OR "bank_code" IN ('VNPAYQR', 'VNBANK'));

ALTER TABLE "stock_reservations"
  ADD CONSTRAINT "stock_reservations_order_id_fkey"
  FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "orders_status_payment_deadline_at_idx"
  ON "orders"("status", "payment_deadline_at");
CREATE INDEX "stock_reservations_order_id_state_expires_at_idx"
  ON "stock_reservations"("order_id", "state", "expires_at");
