-- CreateTable
CREATE TABLE "CommunityConfig" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "instanceName" TEXT,
    "namePrefix" TEXT NOT NULL DEFAULT 'AutosCar Ofertas',
    "capacity" INTEGER NOT NULL DEFAULT 1000,
    "adminsOnly" BOOLEAN NOT NULL DEFAULT true,
    "description" TEXT NOT NULL DEFAULT '',
    "photoUrl" TEXT,
    "adminPhones" TEXT[],
    "ctaPhone" TEXT NOT NULL DEFAULT '',
    "carsPerPost" INTEGER NOT NULL DEFAULT 3,
    "schedule" JSONB NOT NULL,
    "pollDay" INTEGER NOT NULL DEFAULT 1,
    "pollTime" TEXT NOT NULL DEFAULT '10:00',
    "catalogSyncTime" TEXT NOT NULL DEFAULT '06:00',
    "aiModel" TEXT NOT NULL DEFAULT 'gpt-4o-mini',
    "aiPrompt" TEXT NOT NULL DEFAULT '',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommunityConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommunityGroup" (
    "id" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "jid" TEXT NOT NULL,
    "inviteLink" TEXT,
    "memberCount" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'active',
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommunityGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommunityPost" (
    "id" TEXT NOT NULL,
    "slotKey" TEXT,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "title" TEXT,
    "body" TEXT,
    "imageUrl" TEXT,
    "payload" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "CommunityPost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CatalogAd" (
    "id" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "brand" TEXT,
    "model" TEXT,
    "version" TEXT,
    "year" TEXT,
    "km" INTEGER,
    "price" INTEGER NOT NULL,
    "previousPrice" INTEGER,
    "priceDroppedAt" TIMESTAMP(3),
    "photo" TEXT,
    "url" TEXT NOT NULL,
    "city" TEXT,
    "state" TEXT,
    "sellerName" TEXT,
    "adCreatedAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastPostedAt" TIMESTAMP(3),

    CONSTRAINT "CatalogAd_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CommunityGroup_number_key" ON "CommunityGroup"("number");

-- CreateIndex
CREATE UNIQUE INDEX "CommunityGroup_jid_key" ON "CommunityGroup"("jid");

-- CreateIndex
CREATE UNIQUE INDEX "CommunityPost_slotKey_key" ON "CommunityPost"("slotKey");

-- CreateIndex
CREATE INDEX "CommunityPost_createdAt_idx" ON "CommunityPost"("createdAt");

-- CreateIndex
CREATE INDEX "CommunityPost_type_idx" ON "CommunityPost"("type");

-- CreateIndex
CREATE INDEX "CatalogAd_active_adCreatedAt_idx" ON "CatalogAd"("active", "adCreatedAt");

-- CreateIndex
CREATE INDEX "CatalogAd_active_price_idx" ON "CatalogAd"("active", "price");

-- CreateIndex
CREATE INDEX "CatalogAd_model_idx" ON "CatalogAd"("model");

