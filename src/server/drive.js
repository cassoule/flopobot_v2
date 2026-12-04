import express from "express";
import { attachDriveRooms } from "flopodrive/server/drive-rooms.js";
import prisma from "../prisma/client.js";
import { maintenance } from "../game/state.js";
import { requireAuth, verifyToken } from "./middleware/auth.js";

/**
 * FlopoDrive (the 3D racing game served at /drive/, own repo ../flopodrive).
 *
 * For now the game is a closed beta: only users with the "Bêta" role (users.isBeta, set
 * from the admin panel) may play. The game asks GET /api/drive/access when it loads, and
 * the multiplayer namespace (socket.io /drive) refuses everyone else.
 */

/** The user, if they may play FlopoDrive. */
async function betaUser(userId) {
	if (!userId) return null;
	const user = await prisma.user.findUnique({
		where: { id: userId },
		select: { id: true, username: true, globalName: true, isBeta: true },
	});
	return user?.isBeta === 1 ? user : null;
}

/** REST: GET /api/drive/access → { beta, name } (401 without a valid token). */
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

	attachDriveRooms(drive, { identify: (socket) => ({ id: socket.userId, name: socket.userName }) });
	console.log("[FlopoDrive rooms on /drive]");
}
