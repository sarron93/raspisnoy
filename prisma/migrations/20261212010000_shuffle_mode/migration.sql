ALTER TABLE "rooms" ADD COLUMN "shuffle_mode" TEXT NOT NULL DEFAULT 'uniform'
    CHECK ("shuffle_mode" IN ('uniform', 'home'));
