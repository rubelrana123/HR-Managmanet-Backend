ALTER TABLE "leave_encashments" ADD COLUMN "idempotencyKey" UUID;

CREATE UNIQUE INDEX "leave_encashments_employeeId_idempotencyKey_key"
ON "leave_encashments" ("employeeId", "idempotencyKey");
