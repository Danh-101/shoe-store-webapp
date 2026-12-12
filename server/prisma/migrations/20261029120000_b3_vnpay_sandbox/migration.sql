-- B3 VNPAY Sandbox is additive. Existing COD orders are preserved and
-- explicitly backfilled as not requiring an online payment.
ALTER TYPE "EmailTemplate" ADD VALUE 'PAYMENT_CONFIRMED';

CREATE TYPE "OrderPaymentStatus" AS ENUM (
  'NOT_REQUIRED',
  'PENDING',
  'PAID',
  'FAILED',
  'NEEDS_RECONCILIATION',
  'REFUND_REQUIRED'
);

CREATE TYPE "PaymentAttemptStatus" AS ENUM (
  'PENDING',
  'PAID',
  'FAILED',
  'NEEDS_RECONCILIATION'
);

CREATE TYPE "PaymentVerificationSource" AS ENUM ('IPN', 'QUERYDR');
CREATE TYPE "StockReservationState" AS ENUM ('HELD', 'SOLD', 'RELEASED');
CREATE TYPE "PaymentExceptionReason" AS ENUM ('LATE_PAYMENT', 'DUPLICATE_PAYMENT');
CREATE TYPE "PaymentExceptionStatus" AS ENUM ('NEEDS_REVIEW');

ALTER TABLE "orders"
  ADD COLUMN "payment_status" "OrderPaymentStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
  ADD COLUMN "paid_at" TIMESTAMPTZ,
  ADD COLUMN "payment_cancel_reason" VARCHAR(80),
  ADD COLUMN "applied_payment_attempt_id" UUID;

CREATE TABLE "payment_attempts" (
  "id" UUID NOT NULL,
  "order_id" INTEGER NOT NULL,
  "provider" VARCHAR(20) NOT NULL DEFAULT 'VNPAY',
  "environment" VARCHAR(20) NOT NULL DEFAULT 'SANDBOX',
  "txn_ref" VARCHAR(100) NOT NULL,
  "sequence" INTEGER NOT NULL,
  "amount" DECIMAL(12,0) NOT NULL,
  "status" "PaymentAttemptStatus" NOT NULL DEFAULT 'PENDING',
  "provider_created_at" TIMESTAMPTZ NOT NULL,
  "gateway_expires_at" TIMESTAMPTZ NOT NULL,
  "reservation_expires_at" TIMESTAMPTZ NOT NULL,
  "verified_source" "PaymentVerificationSource",
  "gateway_transaction_no" VARCHAR(50),
  "provider_response_code" VARCHAR(10),
  "provider_transaction_status" VARCHAR(10),
  "paid_at" TIMESTAMPTZ,
  "finalized_at" TIMESTAMPTZ,
  "applied_to_order_at" TIMESTAMPTZ,
  "next_reconcile_at" TIMESTAMPTZ,
  "reconcile_count" INTEGER NOT NULL DEFAULT 0,
  "last_reconciled_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL,

  CONSTRAINT "payment_attempts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "payment_attempts_amount_nonnegative" CHECK ("amount" >= 0),
  CONSTRAINT "payment_attempts_sequence_positive" CHECK ("sequence" > 0),
  CONSTRAINT "payment_attempts_expiry_order" CHECK ("reservation_expires_at" >= "gateway_expires_at")
);

CREATE TABLE "stock_reservations" (
  "id" UUID NOT NULL,
  "payment_attempt_id" UUID NOT NULL,
  "variant_id" INTEGER NOT NULL,
  "quantity" INTEGER NOT NULL,
  "state" "StockReservationState" NOT NULL DEFAULT 'HELD',
  "expires_at" TIMESTAMPTZ NOT NULL,
  "sold_at" TIMESTAMPTZ,
  "released_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL,

  CONSTRAINT "stock_reservations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stock_reservations_quantity_positive" CHECK ("quantity" > 0)
);

CREATE TABLE "payment_audit_events" (
  "id" UUID NOT NULL,
  "payment_attempt_id" UUID NOT NULL,
  "source" VARCHAR(20) NOT NULL,
  "event_type" VARCHAR(50) NOT NULL,
  "signature_valid" BOOLEAN,
  "response_code" VARCHAR(10),
  "transaction_status" VARCHAR(10),
  "gateway_transaction_no" VARCHAR(50),
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "payment_audit_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "payment_exceptions" (
  "id" UUID NOT NULL,
  "order_id" INTEGER NOT NULL,
  "payment_attempt_id" UUID NOT NULL,
  "reason" "PaymentExceptionReason" NOT NULL,
  "status" "PaymentExceptionStatus" NOT NULL DEFAULT 'NEEDS_REVIEW',
  "amount" DECIMAL(12,0) NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL,

  CONSTRAINT "payment_exceptions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "payment_exceptions_amount_nonnegative" CHECK ("amount" >= 0)
);

CREATE UNIQUE INDEX "payment_attempts_txn_ref_key" ON "payment_attempts"("txn_ref");
CREATE UNIQUE INDEX "payment_attempts_order_id_sequence_key" ON "payment_attempts"("order_id", "sequence");
CREATE INDEX "payment_attempts_order_id_status_idx" ON "payment_attempts"("order_id", "status");
CREATE INDEX "payment_attempts_status_next_reconcile_at_idx" ON "payment_attempts"("status", "next_reconcile_at");
CREATE INDEX "payment_attempts_reservation_expires_at_idx" ON "payment_attempts"("reservation_expires_at");

CREATE UNIQUE INDEX "stock_reservations_payment_attempt_id_variant_id_key"
  ON "stock_reservations"("payment_attempt_id", "variant_id");
CREATE INDEX "stock_reservations_state_expires_at_idx" ON "stock_reservations"("state", "expires_at");
CREATE INDEX "stock_reservations_variant_id_state_idx" ON "stock_reservations"("variant_id", "state");

CREATE INDEX "payment_audit_events_payment_attempt_id_created_at_idx"
  ON "payment_audit_events"("payment_attempt_id", "created_at");

CREATE UNIQUE INDEX "payment_exceptions_payment_attempt_id_reason_key"
  ON "payment_exceptions"("payment_attempt_id", "reason");
CREATE INDEX "payment_exceptions_order_id_status_idx" ON "payment_exceptions"("order_id", "status");
CREATE UNIQUE INDEX "orders_applied_payment_attempt_id_key" ON "orders"("applied_payment_attempt_id");

ALTER TABLE "payment_attempts"
  ADD CONSTRAINT "payment_attempts_order_id_fkey"
  FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "orders"
  ADD CONSTRAINT "orders_applied_payment_attempt_id_fkey"
  FOREIGN KEY ("applied_payment_attempt_id") REFERENCES "payment_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stock_reservations"
  ADD CONSTRAINT "stock_reservations_payment_attempt_id_fkey"
  FOREIGN KEY ("payment_attempt_id") REFERENCES "payment_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "stock_reservations_variant_id_fkey"
  FOREIGN KEY ("variant_id") REFERENCES "variants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payment_audit_events"
  ADD CONSTRAINT "payment_audit_events_payment_attempt_id_fkey"
  FOREIGN KEY ("payment_attempt_id") REFERENCES "payment_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payment_exceptions"
  ADD CONSTRAINT "payment_exceptions_order_id_fkey"
  FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "payment_exceptions_payment_attempt_id_fkey"
  FOREIGN KEY ("payment_attempt_id") REFERENCES "payment_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
