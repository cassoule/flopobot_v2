// Copy of flopodrive/server/drive-rooms.js (github.com/cassoule/flopodrive): embedded here
// rather than installed with file:../flopodrive, so the deployment does not depend on a
// sibling checkout. Copy it again after each change of the FlopoDrive protocol: a game and
// a server that do not match say so (PROTOCOL_VERSION, checked by the game on "hello").

/**
 * FlopoDrive multiplayer rooms — mounts on a socket.io namespace (see src/net/protocol.ts
 * for the messages). Plain JavaScript with no dependency, so any Node server can use it:
 *
 *   import { attachDriveRooms } from 'flopodrive/server/drive-rooms.js'
 *   attachDriveRooms(io.of('/drive'), { identify: (socket) => ({ id: socket.userId }) })
 *
 * The server keeps the rooms, the phases (waiting → countdown → running → results) and
 * the standings, and relays the cars' positions. The clients drive their own car and
 * report their times, checked for plausibility against the server clock: fine for casual
 * play. A strict server could rebuild the map (generateMap is pure) and replay the runs.
 */
import { randomUUID } from 'node:crypto'

/** @typedef {import('../src/net/protocol.ts').RoomConfig} RoomConfig */
/** @typedef {import('../src/net/protocol.ts').RoomState} RoomState */
/** @typedef {import('../src/net/protocol.ts').RoomSummary} RoomSummary */
/** @typedef {import('../src/net/protocol.ts').Standing} Standing */
/** @typedef {import('../src/net/protocol.ts').CarState} CarState */
/** @typedef {import('../src/net/protocol.ts').Profile} Profile */
/** @typedef {import('socket.io').Socket} Socket */
/** @typedef {(reply: object) => void} Ack */

/**
 * @typedef {object} ServerPlayer
 * @property {string} id
 * @property {string} name
 * @property {Profile['car']} car
 * @property {Profile['appearance']} appearance
 * @property {boolean} ready
 * @property {ServerRoom | null} room
 * @property {number | null} finishTime race finish (s)
 * @property {number | null} best time attack best run (s)
 * @property {number} gates
 * @property {number[]} splits race: time at each gate crossed (s)
 * @property {number} runs
 * @property {number} lastGateAt server time of the last gate (ms)
 * @property {number} lastStateAt
 */
/**
 * @typedef {object} ServerRoom
 * @property {string} code
 * @property {string} name
 * @property {RoomConfig} config
 * @property {import('../src/net/protocol.ts').RoomPhase} phase
 * @property {Map<string, ServerPlayer>} players
 * @property {string} hostId
 * @property {number | null} startAt
 * @property {number | null} endAt
 * @property {number | null} firstFinishAt
 * @property {number} resultsUntil
 */

// Keep in step with src/net/protocol.ts.
const PROTOCOL_VERSION = 2
const MAX_PLAYERS = 8
const SESSION_DURATIONS = [180, 300, 600]
const COUNTDOWN_MS = 4000
/** Race: once someone has finished, the others have this long (ms). */
const RACE_GRACE_MS = 45_000
/** Race: longest race (ms). */
const RACE_MAX_MS = 20 * 60_000
/** How long the results stay up before the room is open again (ms). */
const RESULTS_MS = 12_000
/** Fastest plausible run (s), and the slack on the server clock (s). */
const MIN_RUN = 4
const CLOCK_SLACK = 2
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'

/** @param {unknown} value @param {number} max @param {string} fallback */
const text = (value, max, fallback) => {
  const t = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''
  return t || fallback
}
/** @param {unknown} v @returns {v is number} */
const finite = (v) => typeof v === 'number' && Number.isFinite(v)
/** @param {unknown} v @param {number} n */
const numbers = (v, n) => Array.isArray(v) && v.length === n && v.every(finite)

/** @param {unknown} raw @returns {Profile} */
function sanitizeProfile(raw) {
  const p = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {})
  const appearance = p.appearance && typeof p.appearance === 'object' && JSON.stringify(p.appearance).length < 800 ? p.appearance : {}
  return {
    name: text(p.name, 20, 'Pilote'),
    car: /** @type {any} */ (text(p.car, 16, 'rally')),
    appearance: /** @type {any} */ (appearance),
  }
}

/** @param {unknown} raw @param {RoomConfig} base @returns {RoomConfig} */
function sanitizeConfig(raw, base) {
  const c = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {})
  return {
    mode: c.mode === 'race' || c.mode === 'timeAttack' ? c.mode : base.mode,
    map: typeof c.map === 'string' && c.map.length <= 800 ? c.map : base.map,
    duration: SESSION_DURATIONS.includes(/** @type {number} */ (c.duration)) ? /** @type {number} */ (c.duration) : base.duration,
    collisions: typeof c.collisions === 'boolean' ? c.collisions : base.collisions,
  }
}

/** @param {unknown} raw @returns {CarState | null} */
function sanitizeState(raw) {
  const s = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {})
  if (!finite(s.at) || !numbers(s.p, 3) || !numbers(s.q, 4) || !finite(s.s) || !numbers(s.w, 4)) return null
  return /** @type {CarState} */ ({ at: s.at, p: s.p, q: s.q, s: s.s, w: s.w })
}

/**
 * @param {import('socket.io').Namespace | import('socket.io').Server} nsp
 * @param {{ identify?: (socket: import('socket.io').Socket) => { id?: string, name?: string } | undefined, now?: () => number }} [options]
 */
export function attachDriveRooms(nsp, options = {}) {
  const now = options.now ?? Date.now
  /** @type {Map<string, ServerRoom>} */
  const rooms = new Map()

  /** @param {ServerRoom} room */
  const channel = (room) => `drive:${room.code}`

  const newCode = () => {
    for (;;) {
      let code = ''
      for (let i = 0; i < 4; i++) code += CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)]
      if (!rooms.has(code)) return code
    }
  }

  /** @param {ServerRoom} room @returns {Standing[]} */
  const standings = (room) => {
    const list = [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      time: room.config.mode === 'race' ? p.finishTime : p.best,
      gates: p.gates,
      splits: room.config.mode === 'race' ? p.splits : [],
      finished: p.finishTime !== null,
      runs: p.runs,
      lastGateAt: p.lastGateAt,
    }))
    if (room.config.mode === 'race') {
      list.sort((a, b) =>
        a.finished !== b.finished ? (a.finished ? -1 : 1) : a.finished ? (a.time ?? 0) - (b.time ?? 0) : b.gates - a.gates || a.lastGateAt - b.lastGateAt,
      )
    } else {
      list.sort((a, b) => Number(a.time === null) - Number(b.time === null) || (a.time ?? 0) - (b.time ?? 0) || b.runs - a.runs)
    }
    return list.map(({ lastGateAt: _, ...s }) => s)
  }

  /** @param {ServerRoom} room @returns {RoomState} */
  const snapshot = (room) => ({
    code: room.code,
    name: room.name,
    config: room.config,
    phase: room.phase,
    players: [...room.players.values()].map((p) => ({ id: p.id, name: p.name, car: p.car, appearance: p.appearance, ready: p.ready, host: p.id === room.hostId })),
    startAt: room.startAt,
    endAt: room.endAt,
    standings: standings(room),
    serverNow: now(),
  })

  /** @param {ServerRoom} room */
  const broadcast = (room) => nsp.to(channel(room)).emit('room', snapshot(room))

  /** @param {ServerRoom} room */
  const resetRuns = (room) => {
    for (const p of room.players.values()) {
      p.finishTime = null
      p.best = null
      p.gates = 0
      p.splits = []
      p.runs = 0
      p.lastGateAt = 0
    }
  }

  /** @param {Socket} socket @param {ServerPlayer} player */
  const leaveRoom = (socket, player) => {
    const room = player.room
    if (!room) return
    player.room = null
    room.players.delete(player.id)
    socket.leave(channel(room))
    socket.emit('room', null)
    if (room.players.size === 0) {
      rooms.delete(room.code)
      return
    }
    if (room.hostId === player.id) room.hostId = /** @type {string} */ (room.players.keys().next().value)
    broadcast(room)
  }

  /** @param {Socket} socket @param {ServerPlayer} player @param {ServerRoom} room */
  const joinRoom = (socket, player, room) => {
    if (player.room) leaveRoom(socket, player)
    player.room = room
    player.ready = false
    player.finishTime = null
    player.best = null
    player.gates = 0
    player.splits = []
    player.runs = 0
    player.lastGateAt = 0
    room.players.set(player.id, player)
    socket.join(channel(room))
    broadcast(room)
  }

  // Phases move on with the clock.
  const tick = () => {
    const t = now()
    for (const room of rooms.values()) {
      if (room.phase === 'countdown' && t >= (room.startAt ?? 0)) {
        room.phase = 'running'
        broadcast(room)
      } else if (room.phase === 'running') {
        const players = [...room.players.values()]
        const over =
          room.config.mode === 'timeAttack'
            ? t >= (room.endAt ?? 0)
            : players.every((p) => p.finishTime !== null) || (room.firstFinishAt !== null && t >= room.firstFinishAt + RACE_GRACE_MS) || t >= (room.startAt ?? 0) + RACE_MAX_MS
        if (over) {
          room.phase = 'results'
          room.resultsUntil = t + RESULTS_MS
          broadcast(room)
        }
      } else if (room.phase === 'results' && t >= room.resultsUntil) {
        room.phase = 'waiting'
        room.startAt = null
        room.endAt = null
        for (const p of room.players.values()) p.ready = false
        broadcast(room)
      }
    }
  }
  const timer = setInterval(tick, 200)
  timer.unref?.()

  nsp.on('connection', (socket) => {
    const identity = options.identify?.(socket) ?? {}
    /** @type {ServerPlayer} */
    const player = {
      id: identity.id ?? randomUUID(),
      name: identity.name ?? 'Pilote',
      car: 'rally',
      appearance: /** @type {any} */ ({}),
      ready: false,
      room: null,
      finishTime: null,
      best: null,
      gates: 0,
      splits: [],
      runs: 0,
      lastGateAt: 0,
      lastStateAt: 0,
    }
    /** @param {unknown} ack @param {object} value */
    const reply = (ack, value) => typeof ack === 'function' && ack(value)
    /** @param {unknown} ack @param {string} error */
    const fail = (ack, error) => reply(ack, { ok: false, error })

    socket.on('hello', (raw, ack) => {
      const profile = sanitizeProfile(raw)
      if (!identity.name) player.name = profile.name
      player.car = profile.car
      player.appearance = profile.appearance
      reply(ack, { ok: true, id: player.id, serverNow: now(), version: PROTOCOL_VERSION })
    })

    socket.on('time', (ack) => reply(ack, { ok: true, serverNow: now() }))

    socket.on('rooms', (ack) => {
      /** @type {RoomSummary[]} */
      const list = [...rooms.values()]
        .filter((r) => r.players.size < MAX_PLAYERS)
        .map((r) => ({ code: r.code, name: r.name, mode: r.config.mode, map: r.config.map, players: r.players.size, phase: r.phase }))
      reply(ack, { ok: true, rooms: list })
    })

    socket.on('create', (raw, ack) => {
      const data = /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {})
      const config = sanitizeConfig(data.config, { mode: 'race', map: 'seed=flopo', duration: 300, collisions: false })
      /** @type {ServerRoom} */
      const room = {
        code: newCode(),
        name: text(data.name, 24, `Salon de ${player.name}`),
        config,
        phase: 'waiting',
        players: new Map(),
        hostId: player.id,
        startAt: null,
        endAt: null,
        firstFinishAt: null,
        resultsUntil: 0,
      }
      rooms.set(room.code, room)
      joinRoom(socket, player, room)
      reply(ack, { ok: true, room: snapshot(room) })
    })

    socket.on('join', (code, ack) => {
      const room = rooms.get(text(code, 8, '').toUpperCase())
      if (!room) return fail(ack, 'Salon introuvable')
      if (room.players.has(player.id)) return reply(ack, { ok: true, room: snapshot(room) })
      if (room.players.size >= MAX_PLAYERS) return fail(ack, 'Salon complet')
      if (room.config.mode === 'race' && (room.phase === 'countdown' || room.phase === 'running')) return fail(ack, 'Course en cours, réessaie dans un instant')
      joinRoom(socket, player, room)
      reply(ack, { ok: true, room: snapshot(room) })
    })

    socket.on('leave', () => leaveRoom(socket, player))

    socket.on('config', (raw) => {
      const room = player.room
      if (!room || room.hostId !== player.id || room.phase !== 'waiting') return
      room.config = sanitizeConfig(raw, room.config)
      for (const p of room.players.values()) p.ready = false // a new map: everyone gets ready again
      broadcast(room)
    })

    socket.on('profile', (raw) => {
      const profile = sanitizeProfile(raw)
      if (!identity.name) player.name = profile.name
      player.car = profile.car
      player.appearance = profile.appearance
      if (player.room) broadcast(player.room)
    })

    socket.on('ready', (ready) => {
      const room = player.room
      if (!room || room.phase !== 'waiting') return
      player.ready = ready === true
      broadcast(room)
    })

    socket.on('start', (ack) => {
      const room = player.room
      if (!room || room.hostId !== player.id) return fail(ack, 'Seul l’hôte peut lancer')
      if (room.phase !== 'waiting') return fail(ack, 'Déjà lancé')
      if ([...room.players.values()].some((p) => p.id !== room.hostId && !p.ready)) return fail(ack, 'Tout le monde n’est pas prêt')
      resetRuns(room)
      room.phase = 'countdown'
      room.startAt = now() + COUNTDOWN_MS
      room.endAt = room.config.mode === 'timeAttack' ? room.startAt + room.config.duration * 1000 : null
      room.firstFinishAt = null
      broadcast(room)
      reply(ack, { ok: true })
    })

    socket.on('state', (raw) => {
      const room = player.room
      const t = now()
      if (!room || t - player.lastStateAt < 25) return // at most ~40 per second
      const state = sanitizeState(raw)
      if (!state) return
      player.lastStateAt = t
      socket.to(channel(room)).volatile.emit('state', player.id, state)
    })

    /** Seconds since the GO (server clock). @param {ServerRoom} room */
    const elapsed = (room) => (now() - (room.startAt ?? now())) / 1000

    socket.on('progress', (raw) => {
      const room = player.room
      if (!room || room.phase !== 'running' || room.config.mode !== 'race' || player.finishTime !== null) return
      const gates = /** @type {any} */ (raw)?.gates
      if (!Number.isInteger(gates) || gates <= player.gates || gates > player.gates + 2) return
      // The time at each gate (gaps to the leader), when plausible: never ahead of the server clock.
      const time = /** @type {any} */ (raw)?.time
      const previous = player.splits[player.splits.length - 1] ?? 0
      const split = finite(time) && time >= previous && time <= elapsed(room) + CLOCK_SLACK ? time : null
      while (player.splits.length < gates) player.splits.push(split ?? previous)
      player.gates = gates
      player.lastGateAt = now()
      broadcast(room)
    })

    socket.on('finish', (raw, ack) => {
      const room = player.room
      const time = /** @type {any} */ (raw)?.time
      if (!room) return fail(ack, 'Pas dans un salon')
      if (room.phase !== 'running' || !finite(time)) return fail(ack, 'La course n’est plus en cours')
      // Plausible: not faster than the server clock allows (nor absurdly fast).
      if (time < MIN_RUN || time > elapsed(room) + CLOCK_SLACK) return fail(ack, 'Temps refusé par le serveur (horloges désynchronisées ?)')
      if (room.config.mode === 'race') {
        if (player.finishTime !== null) return fail(ack, 'Arrivée déjà enregistrée')
        player.finishTime = time
        if (room.firstFinishAt === null) room.firstFinishAt = now()
      } else {
        player.runs++
        if (player.best === null || time < player.best) player.best = time
      }
      reply(ack, { ok: true })
      broadcast(room)
    })

    socket.on('disconnect', () => leaveRoom(socket, player))
  })

  return {
    /** Rooms open right now (for monitoring). */
    get size() {
      return rooms.size
    },
    close() {
      clearInterval(timer)
    },
  }
}
