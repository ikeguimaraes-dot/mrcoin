-- Existing spins and grants from the previous server version reserved 1000 coins.
ALTER TABLE "Spin" ADD COLUMN "reservedAmount" INTEGER NOT NULL DEFAULT 1000;
