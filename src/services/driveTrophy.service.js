import prisma from "../prisma/client.js";
import { dailyDate } from "../server/drive-daily.js";
import { createDriveTrophies } from "../server/drive-trophies.js";
import { driveDailyStore } from "./driveDaily.service.js";

/**
 * FlopoDrive's trophies, stored with Prisma (table drive_trophies): the TrophyStore that
 * src/server/drive-trophies.js expects, and the trophies themselves.
 */

const displayName = (user) => (user ? user.globalName || user.username : null);

export const driveTrophyStore = {
	async add(awards) {
		// Only accounts that exist (a guest never gets here: the rooms need a sign-in).
		await prisma.driveTrophy.createMany({
			data: awards.map((a) => ({
				userId: a.userId,
				tier: a.tier,
				source: a.source,
				label: a.label.slice(0, 64),
				rank: a.rank ?? null,
				createdAt: new Date(a.at),
			})),
		});
	},

	async tiers(userId) {
		const rows = await prisma.driveTrophy.groupBy({ by: ["tier"], where: { userId }, _count: { _all: true } });
		const tiers = [0, 0, 0, 0, 0];
		for (const r of rows) if (r.tier >= 1 && r.tier <= 5) tiers[r.tier - 1] = r._count._all;
		return tiers;
	},

	async recent(userId, limit) {
		const rows = await prisma.driveTrophy.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: limit });
		return rows.map((r) => ({ tier: r.tier, source: r.source, label: r.label, rank: r.rank, at: r.createdAt.getTime() }));
	},

	async labelled(userId, source, label) {
		const rows = await prisma.driveTrophy.findMany({ where: { userId, source, label }, select: { rank: true } });
		return rows.map((r) => r.rank);
	},

	async totals() {
		const rows = await prisma.driveTrophy.groupBy({ by: ["userId", "tier"], _count: { _all: true } });
		const users = await prisma.user.findMany({
			where: { id: { in: [...new Set(rows.map((r) => r.userId))] } },
			select: { id: true, username: true, globalName: true },
		});
		const names = new Map(users.map((u) => [u.id, displayName(u)]));
		const totals = new Map();
		for (const r of rows) {
			if (!totals.has(r.userId)) totals.set(r.userId, { userId: r.userId, name: names.get(r.userId) ?? r.userId, tiers: [0, 0, 0, 0, 0] });
			if (r.tier >= 1 && r.tier <= 5) totals.get(r.userId).tiers[r.tier - 1] = r._count._all;
		}
		return [...totals.values()];
	},
};

export const driveTrophies = createDriveTrophies(driveTrophyStore, { dailyDate });

/** The tracks of the day that are over give their trophies (once each): at midnight, and now and then. */
export async function settleDriveDays() {
	await driveTrophies.settleDaily(driveDailyStore);
}
