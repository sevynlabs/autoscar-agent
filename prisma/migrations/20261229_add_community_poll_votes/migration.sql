-- CreateTable
CREATE TABLE "CommunityPollMessage" (
    "id" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "sender" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommunityPollMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CommunityPollVote" (
    "pollMessageId" TEXT NOT NULL,
    "voter" TEXT NOT NULL,
    "selected" TEXT[],
    "readable" BOOLEAN NOT NULL DEFAULT true,
    "votedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommunityPollVote_pkey" PRIMARY KEY ("pollMessageId","voter")
);

-- AddForeignKey
ALTER TABLE "CommunityPollVote" ADD CONSTRAINT "CommunityPollVote_pollMessageId_fkey" FOREIGN KEY ("pollMessageId") REFERENCES "CommunityPollMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Como nas outras tabelas: nada de acesso pela API pública do Supabase.
ALTER TABLE "CommunityPollMessage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CommunityPollVote" ENABLE ROW LEVEL SECURITY;
