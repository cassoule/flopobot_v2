-- AlterTable
ALTER TABLE "drive_otd" ADD COLUMN "settled_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "drive_trophies" (
    "id" SERIAL NOT NULL,
    "user_id" TEXT NOT NULL,
    "tier" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "rank" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "drive_trophies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "drive_trophies_user_id_created_at_idx" ON "drive_trophies"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "drive_trophies" ADD CONSTRAINT "drive_trophies_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
