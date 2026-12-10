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
 * the standings, and relays the cars' positions. The clients drive their own car (the
 * host's game drives the bots too) and report their times, checked for plausibility
 * against the server clock: fine for casual play. A strict server could rebuild the map
 * (generateMap is pure) and replay the runs.
 *
 * Spectators sit in the room without a car: they are not ranked, need not be ready, and
 * may come in during a race. Their drone's pose is relayed like a car's.
 */
import { randomUUID } from 'node:crypto'

/** @typedef {import('../src/net/protocol.ts').RoomConfig} RoomConfig */
/** @typedef {import('../src/net/protocol.ts').RoomState} RoomState */
/** @typedef {import('../src/net/protocol.ts').RoomSummary} RoomSummary */
/** @typedef {import('../src/net/protocol.ts').Standing} Standing */
/** @typedef {import('../src/net/protocol.ts').CarState} CarState */
/** @typedef {import('../src/net/protocol.ts').Profile} Profile */
/** @typedef {import('../src/net/protocol.ts').BotLevel} BotLevel */
/** @typedef {import('socket.io').Socket} Socket */
/** @typedef {(reply: object) => void} Ack */

/**
 * @typedef {object} ServerPlayer
 * @property {string} id
 * @property {string} name
 * @property {Profile['car']} car
 * @property {Profile['appearance']} appearance
 * @property {boolean} ready
 * @property {boolean} spectator no car: watches the race
 * @property {BotLevel | null} bot driven by the host's game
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
 * @property {Map<string, ServerPlayer>} players in grid order (insertion order)
 * @property {string} hostId
 * @property {number | null} startAt
 * @property {number | null} endAt
 * @property {number | null} firstFinishAt
 * @property {number} resultsUntil
 */

// Keep in step with src/net/protocol.ts.
const PROTOCOL_VERSION = 3
const MAX_PLAYERS = 8
const MAX_SPECTATORS = 8
const SESSION_DURATIONS = [180, 300, 600]
const COUNTDOWN_MS = 4000
const BOT_LEVELS = ['easy', 'medium', 'hard', 'expert']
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
/** @param {unknown} raw @returns {Record<string, unknown>} */
const record = (raw) => /** @type {Record<string, unknown>} */ (raw && typeof raw === 'object' ? raw : {})

/** @param {unknown} raw @param {string} fallbackName @returns {Profile} */
function sanitizeProfile(raw, fallbackName = 'Pilote') {
  const p = record(raw)
  const appearance = p.appearance && typeof p.appearance === 'object' && JSON.stringify(p.appearance).length < 800 ? p.appearance : {}
  return {
    name: text(p.name, 20, fallbackName),
    car: /** @type {any} */ (text(p.car, 16, 'rally')),
    appearance: /** @type {any} */ (appearance),
  }
}

/** @param {unknown} raw @param {RoomConfig} base @returns {RoomConfig} */
function sanitizeConfig(raw, base) {
  const c = record(raw)
  return {
    mode: c.mode === 'race' || c.mode === 'timeAttack' ? c.mode : base.mode,
    map: typeof c.map === 'string' && c.map.length <= 800 ? c.map : base.map,
    duration: SESSION_DURATIONS.includes(/** @type {number} */ (c.duration)) ? /** @type {number} */ (c.duration) : base.duration,
    collisions: typeof c.collisions === 'boolean' ? c.collisions : base.collisions,
  }
}

/** @param {unknown} raw @returns {CarState | null} */
function sanitizeState(raw) {
  const s = record(raw)
  if (!finite(s.at) || !numbers(s.p, 3) || !numbers(s.q, 4) || !finite(s.s) || !numbers(s.w, 4)) return null
  return /** @type {CarState} */ ({ at: s.at, p: s.p, q: s.q, s: s.s, w: s.w })
}

/** @param {unknown} v @returns {v is BotLevel} */
const isBotLevel = (v) => BOT_LEVELS.includes(/** @type {string} */ (v))

/** @param {string} id @param {string} name @returns {ServerPlayer} */
const newPlayer = (id, name) => ({
  id,
  name,
  car: 'rally',
  appearance: /** @type {any} */ ({}),
  ready: false,
  spectator: false,
  bot: null,
  room: null,
  finishTime: null,
  best: null,
  gates: 0,
  splits: [],
  runs: 0,
  lastGateAt: 0,
  lastStateAt: 0,
})

/** A fresh run (a new race, a new session, a new seat). @param {ServerPlayer} p */
const resetRun = (p) => {
  p.finishTime = null
  p.best = null
  p.gates = 0
  p.splits = []
  p.runs = 0
  p.lastGateAt = 0
}

/** The cars on the grid (people and bots), in grid order. @param {ServerRoom} room */
const drivers = (room) => [...room.players.values()].filter((p) => !p.spectator)
/** @param {ServerRoom} room */
const spectators = (room) => [...room.players.values()].filter((p) => p.spectator)
/** @param {ServerRoom} room */
const people = (room) => [...room.players.values()].filter((p) => !p.bot)
/** @param {ServerRoom} room */
const racing = (room) => room.phase === 'countdown' || room.phase === 'running'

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
    const list = drivers(room).map((p) => ({
      id: p.id,
      name: p.name,
      bot: p.bot !== null,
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
    players: [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      car: p.car,
      appearance: p.appearance,
      ready: p.ready,
      host: p.id === room.hostId,
      spectator: p.spectator,
      bot: p.bot,
    })),
    startAt: room.startAt,
    endAt: room.endAt,
    standings: standings(room),
    serverNow: now(),
  })

  /** @param {ServerRoom} room */
  const broadcast = (room) => nsp.to(channel(room)).emit('room', snapshot(room))

  /** @param {Socket} socket @param {ServerPlayer} player */
  const leaveRoom = (socket, player) => {
    const room = player.room
    if (!room) return
    player.room = null
    room.players.delete(player.id)
    socket.leave(channel(room))
    socket.emit('room', null)
    if (people(room).length === 0) {
      rooms.delete(room.code) // bots alone do not keep a room open
      return
    }
    if (room.hostId === player.id) {
      room.hostId = people(room)[0].id
      // Its game drove the bots: in the middle of a race, they go with it (the new host's
      // game takes them on from the next one).
      if (racing(room)) for (const p of [...room.players.values()]) if (p.bot) room.players.delete(p.id)
    }
    broadcast(room)
  }

  /** @param {Socket} socket @param {ServerPlayer} player @param {ServerRoom} room @param {boolean} spectator */
  const joinRoom = (socket, player, room, spectator) => {
    if (player.room) leaveRoom(socket, player)
    player.room = room
    player.ready = false
    player.spectator = spectator
    resetRun(player)
    room.players.set(player.id, player)
    socket.join(channel(room))
    broadcast(room)
  }

  /** Seconds since the GO (server clock). @param {ServerRoom} room */
  const elapsed = (room) => (now() - (room.startAt ?? now())) / 1000

  /** A gate crossed by a driver (race). @param {ServerRoom} room @param {ServerPlayer} p @param {unknown} raw */
  const progress = (room, p, raw) => {
    if (room.phase !== 'running' || room.config.mode !== 'race' || p.spectator || p.finishTime !== null) return
    const data = record(raw)
    const gates = data.gates
    if (!Number.isInteger(gates) || /** @type {number} */ (gates) <= p.gates || /** @type {number} */ (gates) > p.gates + 2) return
    // The time at each gate (gaps to the leader), when plausible: never ahead of the server clock.
    const time = data.time
    const previous = p.splits[p.splits.length - 1] ?? 0
    const split = finite(time) && time >= previous && time <= elapsed(room) + CLOCK_SLACK ? time : null
    while (p.splits.length < /** @type {number} */ (gates)) p.splits.push(split ?? previous)
    p.gates = /** @type {number} */ (gates)
    p.lastGateAt = now()
    broadcast(room)
  }

  /**
   * A finish (race) or a run (time attack) of a driver; the refusal, or null once counted.
   * @param {ServerRoom} room @param {ServerPlayer} p @param {unknown} raw @returns {string | null}
   */
  const finish = (room, p, raw) => {
    const time = record(raw).time
    if (p.spectator) return 'Les spectateurs ne courent pas'
    if (room.phase !== 'running' || !finite(time)) return 'La course n’est plus en cours'
    // Plausible: not faster than the server clock allows (nor absurdly fast).
    if (time < MIN_RUN || time > elapsed(room) + CLOCK_SLACK) return 'Temps refusé par le serveur (horloges désynchronisées ?)'
    if (room.config.mode === 'race') {
      if (p.finishTime !== null) return 'Arrivée déjà enregistrée'
      p.finishTime = time
      if (room.firstFinishAt === null) room.firstFinishAt = now()
    } else {
      p.runs++
      if (p.best === null || time < p.best) p.best = time
    }
    broadcast(room)
    return null
  }

  // Phases move on with the clock.
  const tick = () => {
    const t = now()
    for (const room of rooms.values()) {
      if (room.phase === 'countdown' && t >= (room.startAt ?? 0)) {
        room.phase = 'running'
        broadcast(room)
      } else if (room.phase === 'running') {
        const field = drivers(room)
        const over =
          room.config.mode === 'timeAttack'
            ? t >= (room.endAt ?? 0)
            : field.every((p) => p.finishTime !== null) || (room.firstFinishAt !== null && t >= room.firstFinishAt + RACE_GRACE_MS) || t >= (room.startAt ?? 0) + RACE_MAX_MS
        if (over) {
          room.phase = 'results'
          room.resultsUntil = t + RESULTS_MS
          broadcast(room)
        }
      } else if (room.phase === 'results' && t >= room.resultsUntil) {
        room.phase = 'waiting'
        room.startAt = null
        room.endAt = null
        for (const p of room.players.values()) p.ready = p.bot !== null
        broadcast(room)
      }
    }
  }
  const timer = setInterval(tick, 200)
  timer.unref?.()

  nsp.on('connection', (socket) => {
    const identity = options.identify?.(socket) ?? {}
    const player = newPlayer(identity.id ?? randomUUID(), identity.name ?? 'Pilote')
    /** When the bots' poses last came in (ms): apart from the host's own car's. */
    let botStatesAt = 0
    /** @param {unknown} ack @param {object} value */
    const reply = (ack, value) => typeof ack === 'function' && ack(value)
    /** @param {unknown} ack @param {string} error */
    const fail = (ack, error) => reply(ack, { ok: false, error })
    /** The room I host, if any (bots, config, start). */
    const hosted = () => (player.room && player.room.hostId === player.id ? player.room : null)
    /** One of the bots of the room I host. @param {unknown} id */
    const myBot = (id) => {
      const bot = typeof id === 'string' ? hosted()?.players.get(id) : undefined
      return bot && bot.bot !== null ? bot : null
    }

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
        .filter((r) => drivers(r).length < MAX_PLAYERS || spectators(r).length < MAX_SPECTATORS)
        .map((r) => ({ code: r.code, name: r.name, mode: r.config.mode, map: r.config.map, players: drivers(r).length, spectators: spectators(r).length, phase: r.phase }))
      reply(ack, { ok: true, rooms: list })
    })

    socket.on('create', (raw, ack) => {
      const data = record(raw)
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
      joinRoom(socket, player, room, false)
      reply(ack, { ok: true, room: snapshot(room) })
    })

    socket.on('join', (code, ack) => {
      const room = rooms.get(text(code, 8, '').toUpperCase())
      if (!room) return fail(ack, 'Salon introuvable')
      if (room.players.has(player.id)) return reply(ack, { ok: true, room: snapshot(room) })
      // A race under way, or a full grid: in the stands.
      const spectator = (room.config.mode === 'race' && racing(room)) || drivers(room).length >= MAX_PLAYERS
      if (spectator && spectators(room).length >= MAX_SPECTATORS) return fail(ack, 'Salon complet')
      joinRoom(socket, player, room, spectator)
      reply(ack, { ok: true, room: snapshot(room) })
    })

    socket.on('leave', () => leaveRoom(socket, player))

    socket.on('spectate', (on, ack) => {
      const room = player.room
      if (!room) return fail(ack, 'Pas dans un salon')
      const watch = on === true
      if (watch === player.spectator) return reply(ack, { ok: true })
      if (watch && spectators(room).length >= MAX_SPECTATORS) return fail(ack, 'Trop de spectateurs')
      if (!watch && room.phase !== 'waiting') return fail(ack, 'Tu prendras le volant à la fin de la course')
      if (!watch && drivers(room).length >= MAX_PLAYERS) return fail(ack, 'La grille est complète')
      player.spectator = watch
      player.ready = false
      resetRun(player)
      reply(ack, { ok: true })
      broadcast(room)
    })

    socket.on('config', (raw) => {
      const room = hosted()
      if (!room || room.phase !== 'waiting') return
      room.config = sanitizeConfig(raw, room.config)
      for (const p of room.players.values()) p.ready = p.bot !== null // a new map: everyone gets ready again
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
      const field = drivers(room)
      if (field.length === 0) return fail(ack, 'Personne sur la grille : ajoute un bot ou prends le volant')
      if (field.some((p) => p.bot === null && p.id !== room.hostId && !p.ready)) return fail(ack, 'Tout le monde n’est pas prêt')
      for (const p of room.players.values()) resetRun(p)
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

    socket.on('progress', (raw) => {
      if (player.room) progress(player.room, player, raw)
    })

    socket.on('finish', (raw, ack) => {
      if (!player.room) return fail(ack, 'Pas dans un salon')
      const error = finish(player.room, player, raw)
      reply(ack, error ? { ok: false, error } : { ok: true })
    })

    // ── Bots: the host adds them, its game drives them.

    socket.on('addBot', (raw, ack) => {
      const room = hosted()
      if (!room) return fail(ack, 'Seul l’hôte ajoute des bots')
      if (room.phase !== 'waiting') return fail(ack, 'Entre deux courses seulement')
      if (drivers(room).length >= MAX_PLAYERS) return fail(ack, 'La grille est complète')
      const data = record(raw)
      const profile = sanitizeProfile(data, 'Bot')
      const bot = newPlayer(`bot-${randomUUID().slice(0, 8)}`, profile.name)
      bot.car = profile.car
      bot.appearance = profile.appearance
      bot.bot = isBotLevel(data.level) ? data.level : 'medium'
      bot.ready = true
      bot.room = room
      room.players.set(bot.id, bot)
      reply(ack, { ok: true, id: bot.id })
      broadcast(room)
    })

    socket.on('removeBot', (id) => {
      const room = hosted()
      const bot = myBot(id)
      if (!room || !bot || room.phase !== 'waiting') return
      room.players.delete(bot.id)
      broadcast(room)
    })

    socket.on('botLevel', (raw) => {
      const room = hosted()
      const data = record(raw)
      const bot = myBot(data.id)
      if (!room || !bot || room.phase !== 'waiting' || !isBotLevel(data.level)) return
      bot.bot = data.level
      broadcast(room)
    })

    socket.on('botStates', (raw) => {
      const room = hosted()
      const t = now()
      if (!room || !Array.isArray(raw) || t - botStatesAt < 25) return
      botStatesAt = t
      /** @type {Array<[string, NonNullable<ReturnType<typeof sanitizeState>>]>} */
      const states = []
      for (const entry of raw.slice(0, MAX_PLAYERS)) {
        const bot = Array.isArray(entry) ? myBot(entry[0]) : null
        const state = bot ? sanitizeState(entry[1]) : null
        if (bot && state) states.push([bot.id, state])
      }
      // One message for the pack: volatile ones sent back to back would be dropped, all but the first.
      if (states.length > 0) socket.to(channel(room)).volatile.emit('states', states)
    })

    socket.on('botProgress', (raw) => {
      const room = hosted()
      const bot = myBot(record(raw).id)
      if (room && bot) progress(room, bot, raw)
    })

    socket.on('botFinish', (raw, ack) => {
      const room = hosted()
      const bot = myBot(record(raw).id)
      if (!room || !bot) return fail(ack, 'Bot inconnu')
      const error = finish(room, bot, raw)
      reply(ack, error ? { ok: false, error } : { ok: true })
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
