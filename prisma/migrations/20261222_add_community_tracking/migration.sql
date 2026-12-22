ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "utmSource" TEXT;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "utmMedium" TEXT;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "utmCampaign" TEXT;
ALTER TABLE "CommunityConfig" ADD COLUMN IF NOT EXISTS "carsTarget" INTEGER NOT NULL DEFAULT 20;
ALTER TABLE "CommunityConfig" ADD COLUMN IF NOT EXISTS "linkMode" TEXT NOT NULL DEFAULT 'site';

CREATE TABLE IF NOT EXISTS "CommunityClick" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "adId" INTEGER,
    "groupNumber" INTEGER,
    "source" TEXT,
    "visitor" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CommunityClick_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "CommunityClick_createdAt_idx" ON "CommunityClick"("createdAt");
CREATE INDEX IF NOT EXISTS "CommunityClick_adId_idx" ON "CommunityClick"("adId");

CREATE TABLE IF NOT EXISTS "CommunityMember" (
    "id" TEXT NOT NULL,
    "groupNumber" INTEGER NOT NULL,
    "phoneKey" TEXT NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leftAt" TIMESTAMP(3),
    CONSTRAINT "CommunityMember_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "CommunityMember_groupNumber_phoneKey_key" ON "CommunityMember"("groupNumber", "phoneKey");
CREATE INDEX IF NOT EXISTS "CommunityMember_phoneKey_idx" ON "CommunityMember"("phoneKey");
