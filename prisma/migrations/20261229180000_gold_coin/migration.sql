-- CreateEnum
CREATE TYPE "GoldKind" AS ENUM ('CONVERT', 'DISTRIBUTE', 'WITHDRAW');

-- CreateEnum
CREATE TYPE "GoldStatus" AS ENUM ('PENDING', 'REVIEW', 'PAID', 'REJECTED');

-- CreateTable
CREATE TABLE "GoldProfile" (
    "userId" TEXT NOT NULL,
    "encrypted" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GoldProfile_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "GoldOperation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "intent" TEXT NOT NULL,
    "kind" "GoldKind" NOT NULL,
    "quantity" INTEGER NOT NULL,
    "centsPerGold" INTEGER NOT NULL,
    "coinsPerGold" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GoldOperation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GoldSource" (
    "operationId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "coins" INTEGER NOT NULL,

    CONSTRAINT "GoldSource_pkey" PRIMARY KEY ("operationId","batchId")
);

-- CreateTable
CREATE TABLE "GoldCredit" (
    "operationId" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "GoldCredit_pkey" PRIMARY KEY ("operationId","membershipId")
);

-- CreateTable
CREATE TABLE "GoldWithdrawal" (
    "operationId" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "encrypted" TEXT,
    "quantity" INTEGER NOT NULL,
    "cents" INTEGER NOT NULL,
    "status" "GoldStatus" NOT NULL DEFAULT 'PENDING',
    "reviewerId" TEXT,
    "receipt" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GoldWithdrawal_pkey" PRIMARY KEY ("operationId")
);

-- CreateIndex
CREATE INDEX "GoldOperation_organizationId_kind_createdAt_idx" ON "GoldOperation"("organizationId", "kind", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "GoldOperation_organizationId_actorId_requestKey_key" ON "GoldOperation"("organizationId", "actorId", "requestKey");

-- CreateIndex
CREATE INDEX "GoldCredit_membershipId_idx" ON "GoldCredit"("membershipId");

-- CreateIndex
CREATE UNIQUE INDEX "GoldWithdrawal_receipt_key" ON "GoldWithdrawal"("receipt");

-- CreateIndex
CREATE INDEX "GoldWithdrawal_membershipId_status_idx" ON "GoldWithdrawal"("membershipId", "status");

-- CreateIndex
CREATE INDEX "GoldWithdrawal_status_createdAt_idx" ON "GoldWithdrawal"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "GoldProfile" ADD CONSTRAINT "GoldProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoldOperation" ADD CONSTRAINT "GoldOperation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoldSource" ADD CONSTRAINT "GoldSource_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "GoldOperation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoldSource" ADD CONSTRAINT "GoldSource_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "CoinBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoldCredit" ADD CONSTRAINT "GoldCredit_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "GoldOperation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoldCredit" ADD CONSTRAINT "GoldCredit_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoldWithdrawal" ADD CONSTRAINT "GoldWithdrawal_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "GoldOperation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoldWithdrawal" ADD CONSTRAINT "GoldWithdrawal_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "GoldWithdrawal_one_open" ON "GoldWithdrawal" ("membershipId") WHERE "status" IN ('PENDING','REVIEW');
ALTER TABLE "GoldWithdrawal" ADD CHECK ("quantity" > 0 AND "cents" > 0);
ALTER TABLE "GoldCredit" ADD CHECK ("quantity" > 0);
ALTER TABLE "GoldSource" ADD CHECK ("coins" > 0);
ALTER TABLE "GoldOperation" ADD CHECK ("quantity" > 0 AND "centsPerGold" > 0 AND "coinsPerGold" > 0);
