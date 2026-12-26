-- CreateTable
CREATE TABLE "LeadApiLog" (
    "id" TEXT NOT NULL,
    "leadId" TEXT,
    "leadName" TEXT,
    "leadPhone" TEXT,
    "vehicleUrl" TEXT,
    "status" TEXT NOT NULL,
    "httpStatus" INTEGER,
    "apiLeadId" TEXT,
    "sellerName" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadApiLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LeadApiLog_createdAt_idx" ON "LeadApiLog"("createdAt");

-- CreateIndex
CREATE INDEX "LeadApiLog_leadId_idx" ON "LeadApiLog"("leadId");

-- AddForeignKey
ALTER TABLE "LeadApiLog" ADD CONSTRAINT "LeadApiLog_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;
