import express from "express";
import { attachDriveRooms } from "./drive-rooms.js";
import { DailyError, createDriveDaily } from "./drive-daily.js";
import { driveDailyStore } from "../services/driveDaily.service.js";
import { driveTrophies, settleDriveDays } from "../services/driveTrophy.service.js";
import prisma from "../prisma/client.js";
import { maintenance } from "../game/state.js";
import { requireAuth, verifyToken } from "./middleware/auth.js";

/**
 * FlopoDrive (the 3D racing game served at /drive/, own repo cassoule/flopodrive).
 *
 * For now the game is a closed beta: only users with the "Bêta" role (users.isBeta, set
 * from the admin panel) may play. The game asks GET /api/drive/access when it loads, and
 * the multiplayer namespace (socket.io /drive) refuses everyone else.
 *
 * Track of the day (see drive-daily.js, a copy of the game's server/drive-daily.js): one
 * short track a day for everyone, and a global leaderboard that freezes at midnight
 * (Paris), when the next track comes out.
 *
 * Trophies (see drive-trophies.js): won at the end of a multiplayer session or cup (the
 * rooms hand them over), and with the final ranking of each track of the day (given once
 * the day is over: at midnight, and with the first request of the day), and with the
 * medals of the track of the day (each medal reached, once a day: with the run posted).
 *
 * The rooms include the server's own "daily room" (code JOUR): the track of the day, time
 * attack sessions of 10 minutes one after the other while someone drives.
 */

const daily = createDriveDaily(driveDailyStore);

/** Posting runs: at most one every few seconds per player (a run takes 30 s or more). */
const SUBMIT_INTERVAL = 3000;
const lastSubmit = new Map();

/** The user, if they may play FlopoDrive. */
async function betaUser(userId) {
	if (!userId) return null;
	const user = await prisma.user.findUnique({
		where: { id: userId },
		select: { id: true, username: true, globalName: true, isBeta: true },
	});
	return user?.isBeta === 1 ? user : null;
}

/** Beta testers only (after requireAuth). */
async function requireBeta(req, res, next) {
	try {
		if (await betaUser(req.userId)) return next();
		res.status(403).json({ error: "FlopoDrive est réservé aux bêta-testeurs pour l'instant." });
	} catch (e) {
		console.error("Error checking FlopoDrive access:", e);
		res.status(500).json({ error: "Erreur du serveur." });
	}
}

/** Runs a track-of-the-day call: its result as JSON, a DailyError as its status. */
const dailyCall = (fn) => async (req, res) => {
	try {
		res.json(await fn(req));
	} catch (e) {
		if (e instanceof DailyError) return res.status(e.status).json({ error: e.message });
		console.error("FlopoDrive track of the day:", e);
		res.status(500).json({ error: "Erreur du serveur, réessaie." });
	}
};

/**
 * REST:
 * - GET /api/drive/access → { beta, name } (401 without a valid token);
 * - GET /api/drive/daily → today's track: map, leaderboard, my run, yesterday's podium;
 * - GET /api/drive/daily/:date → a day's leaderboard (frozen once the day is over);
 * - GET /api/drive/daily/:date/ghost/:userId → a player's best run with its ghost;
 * - POST /api/drive/daily/runs { date, map, time, splits, car, appearance, ghost?, medal? } → rank,
 *   and the trophies of the medal reached (once a day each);
 * - GET /api/drive/trophies → { summary: my trophies, top, me, players } (the leaderboard).
 */
export function driveRoutes() {
	const router = express.Router();
	router.get("/access", requireAuth, async (req, res) => {
		try {
			const user = await betaUser(req.userId);
			res.json({ beta: !!user, name: user ? user.globalName || user.username : null });
		} catch (e) {
			console.error("Error checking FlopoDrive access:", e);
			res.status(500).json({ error: "Failed to check access." });
		}
	});

	router.get(
		"/daily",
		requireAuth,
		requireBeta,
		dailyCall(async (req) => {
			// (The midnight cron gives yesterday's trophies; this catches up after a restart.)
			settleDriveDays().catch((e) => console.error("FlopoDrive trophies:", e));
			return daily.today(req.userId);
		}),
	);
	router.get(
		"/trophies",
		requireAuth,
		requireBeta,
		dailyCall(async (req) => ({ summary: await driveTrophies.summary(req.userId), ...(await driveTrophies.leaderboard(req.userId)) })),
	);
	router.get(
		"/daily/:date",
		requireAuth,
		requireBeta,
		dailyCall((req) => daily.day(req.params.date, req.userId)),
	);
	router.get(
		"/daily/:date/ghost/:userId",
		requireAuth,
		requireBeta,
		dailyCall((req) => daily.ghost(req.params.date, req.params.userId)),
	);
	router.post(
		"/daily/runs",
		requireAuth,
		requireBeta,
		dailyCall(async (req) => {
			const now = Date.now();
			if (now - (lastSubmit.get(req.userId) ?? 0) < SUBMIT_INTERVAL)
				throw new DailyError(429, "Doucement : un temps à la fois.");
			lastSubmit.set(req.userId, now);
			const result = await daily.submit(req.userId, req.body);
			// The medal reached: its trophies (and those of the medals below it), once a day.
			const medals = await driveTrophies.awardMedal({
				userId: req.userId,
				name: req.userId,
				date: req.body.date,
				medal: req.body.medal,
			});
			return { ...result, medals };
		}),
	);
	return router;
}

/** Multiplayer rooms on the /drive namespace, for beta users only. */
export function initializeDrive(io) {
	const drive = io.of("/drive");

	// io.use(...) only covers the main namespace: maintenance and auth again here.
	drive.use(async (socket, next) => {
		if (maintenance.active) return next(new Error("Maintenance en cours, reviens un peu plus tard."));
		const token = socket.handshake.auth?.token;
		const payload = token && verifyToken(token);
		if (!payload) return next(new Error("Connecte-toi sur Floposite pour jouer en ligne."));
		try {
			const user = await betaUser(payload.discordId);
			if (!user) return next(new Error("FlopoDrive est réservé aux bêta-testeurs pour l'instant."));
			socket.userId = user.id;
			socket.userName = (user.globalName || user.username || "Pilote").slice(0, 20);
			next();
		} catch (e) {
			console.error("FlopoDrive auth error:", e);
			next(new Error("Erreur du serveur, réessaie."));
		}
	});

	// One connection per account (a player is identified by their Discord id): a new tab
	// takes over from the previous one.
	drive.on("connection", (socket) => {
		for (const other of drive.sockets.values()) {
			if (other.id !== socket.id && other.userId === socket.userId) other.disconnect(true);
		}
	});

	attachDriveRooms(drive, {
		identify: (socket) => ({ id: socket.userId, name: socket.userName }),
		// The daily room's track is the leaderboard's: the same map for both.
		claimDailyMap: async (date, map) => driveDailyStore.claimMap(await driveDailyStore.day(date), map),
		onAwards: (awards) => driveTrophies.award(awards),
	});
	console.log("[FlopoDrive rooms on /drive]");
}
