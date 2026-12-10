-- CreateTable
CREATE TABLE "drive_otd" (
    "id" SERIAL NOT NULL,
    "date" TEXT NOT NULL,
    "map" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "drive_otd_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "drive_otd_runs" (
    "id" TEXT NOT NULL,
    "otd_id" INTEGER NOT NULL,
    "user_id" TEXT NOT NULL,
    "time" INTEGER NOT NULL,
    "splits" TEXT NOT NULL,
    "car" TEXT NOT NULL,
    "appearance" TEXT,
    "ghost" TEXT,
    "runs" INTEGER NOT NULL DEFAULT 1,
    "set_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "drive_otd_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "drive_otd_date_key" ON "drive_otd"("date");

-- CreateIndex
CREATE INDEX "drive_otd_runs_otd_id_time_set_at_idx" ON "drive_otd_runs"("otd_id", "time", "set_at");

-- CreateIndex
CREATE UNIQUE INDEX "drive_otd_runs_otd_id_user_id_key" ON "drive_otd_runs"("otd_id", "user_id");

-- AddForeignKey
ALTER TABLE "drive_otd_runs" ADD CONSTRAINT "drive_otd_runs_otd_id_fkey" FOREIGN KEY ("otd_id") REFERENCES "drive_otd"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drive_otd_runs" ADD CONSTRAINT "drive_otd_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
