-- AlterTable
ALTER TABLE "GoldCredit" ADD COLUMN     "paidAt" TIMESTAMP(3),
ADD COLUMN     "paidBy" TEXT;

-- CreateTable
CREATE TABLE "AwardContact" (
    "membershipId" TEXT NOT NULL,
    "encrypted" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "authorizedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AwardContact_pkey" PRIMARY KEY ("membershipId")
);

-- AddForeignKey
ALTER TABLE "AwardContact" ADD CONSTRAINT "AwardContact_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
