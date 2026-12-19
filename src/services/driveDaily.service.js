import prisma from "../prisma/client.js";
import { dailyDate } from "../server/drive-daily.js";

/**
 * FlopoDrive's track of the day, stored with Prisma (tables drive_otd, drive_otd_runs):
 * the DailyStore that src/server/drive-daily.js expects.
 */

const userSelect = { select: { id: true, username: true, globalName: true, avatarUrl: true } };

/** A leaderboard row (DailyRun) from a database row. */
function toRun(row) {
	return {
		userId: row.userId,
		name: row.user ? row.user.globalName || row.user.username : row.userId,
		avatar: row.user?.avatarUrl ?? null,
		time: row.time,
		splits: JSON.parse(row.splits),
		car: row.car,
		appearance: row.appearance ? JSON.parse(row.appearance) : null,
		ghost: row.ghost ?? null,
		runs: row.runs,
		setAt: row.setAt.getTime(),
	};
}

export const driveDailyStore = {
	/** The day, created if needed (two first requests at once: one creates it). */
	async day(date) {
		try {
			return await prisma.driveOtd.upsert({ where: { date }, create: { date }, update: {} });
		} catch (e) {
			const day = await prisma.driveOtd.findUnique({ where: { date } });
			if (day) return day;
			throw e;
		}
	},

	async find(date) {
		return prisma.driveOtd.findUnique({ where: { date } });
	},

	async previous(before) {
		return prisma.driveOtd.findFirst({
			where: { date: { lt: before }, runs: { some: {} } },
			orderBy: { date: "desc" },
		});
	},

	/** Sets the map of the day if it has none yet; returns the day's map. */
	async claimMap(day, map) {
		if (day.map) return day.map;
		await prisma.driveOtd.updateMany({ where: { id: day.id, map: null }, data: { map } });
		const fresh = await prisma.driveOtd.findUnique({ where: { id: day.id } });
		day.map = fresh.map;
		return fresh.map;
	},

	async run(day, userId) {
		const row = await prisma.driveOtdRun.findUnique({
			where: { otdId_userId: { otdId: day.id, userId } },
			include: { user: userSelect },
		});
		return row ? toRun(row) : null;
	},

	/** A new best (with its ghost), or with `run` null one more finished run. */
	async save(day, userId, run) {
		if (!run) {
			await prisma.driveOtdRun.updateMany({ where: { otdId: day.id, userId }, data: { runs: { increment: 1 } } });
			return;
		}
		const data = {
			time: run.time,
			splits: JSON.stringify(run.splits),
			car: run.car,
			appearance: run.appearance ? JSON.stringify(run.appearance) : null,
			ghost: run.ghost,
			setAt: new Date(run.setAt),
		};
		await prisma.driveOtdRun.upsert({
			where: { otdId_userId: { otdId: day.id, userId } },
			create: { id: `${day.id}-${userId}`, otdId: day.id, userId, runs: 1, ...data },
			update: { ...data, runs: { increment: 1 } },
		});
	},

	/** Fastest first (ties: the first to set it), without the ghosts. */
	async top(day, limit) {
		const rows = await prisma.driveOtdRun.findMany({
			where: { otdId: day.id },
			orderBy: [{ time: "asc" }, { setAt: "asc" }],
			take: limit,
			select: {
				userId: true,
				time: true,
				splits: true,
				car: true,
				appearance: true,
				runs: true,
				setAt: true,
				user: userSelect,
			},
		});
		return rows.map(toRun);
	},

	async ahead(day, time, setAt) {
		return prisma.driveOtdRun.count({
			where: { otdId: day.id, OR: [{ time: { lt: time } }, { time, setAt: { lt: new Date(setAt) } }] },
		});
	},

	async players(day) {
		return prisma.driveOtdRun.count({ where: { otdId: day.id } });
	},

	/** The days over (before this date) with runs whose trophies are not given yet. */
	async unsettled(before) {
		return prisma.driveOtd.findMany({
			where: { date: { lt: before }, settledAt: null, runs: { some: {} } },
			orderBy: { date: "asc" },
		});
	},

	/** Marks the day's trophies given; false if another call got there first. */
	async settle(day) {
		const { count } = await prisma.driveOtd.updateMany({ where: { id: day.id, settledAt: null }, data: { settledAt: new Date() } });
		return count === 1;
	},
};

/** Opens today's track (midnight cron): yesterday's leaderboard is frozen from now on. */
export async function openTodaysDriveOtd() {
	const date = dailyDate();
	await driveDailyStore.day(date);
	console.log(`[FlopoDrive] Track of the day ${date} open.`);
}
