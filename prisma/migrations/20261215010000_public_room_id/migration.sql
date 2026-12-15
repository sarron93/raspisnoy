ALTER TABLE "rooms" ADD COLUMN "public_id" UUID NOT NULL DEFAULT gen_random_uuid();

CREATE UNIQUE INDEX "rooms_public_id_key" ON "rooms"("public_id");
