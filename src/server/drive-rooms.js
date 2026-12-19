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
 *
 * Modes: a race; a time attack session; a cup (races in rounds: the slowest lose a life
 * each round, out at none left, until one is left). The daily room (code JOUR) is the
 * server's own: no host, the track of the day (the first game in posts it: the server does
 * not generate maps), sessions of 10 minutes one after the other while someone drives.
 *
 * Options: `identify` (the account behind a socket), `now`, `claimDailyMap(date, map)`
 * (the daily leaderboard's map of that day: the same track for both), `onAwards(awards)`
 * (trophies won at the end of a session or a cup, see drive-trophies.js), `dailyRoom`
 * (false: no daily room).
 */
import { randomUUID } from 'node:crypto'
import { dailyDate } from './drive-daily.js'
import { placeTier } from './drive-trophies.js'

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
 * @property {string | null} account the account behind it (identify), null for a guest
 * @property {boolean} out cup: eliminated (watches until the cup is over)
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
 * @property {string | null} daily the daily room: the date of its track
 * @property {import('../src/net/protocol.ts').CupState | null} cup
 * @property {import('../src/net/protocol.ts').Award[]} awards trophies won in the session just over
 */

// Keep in step with src/net/protocol.ts.
const PROTOCOL_VERSION = 4
const MAX_PLAYERS = 8
const MAX_SPECTATORS = 8
const SESSION_DURATIONS = [180, 300, 600]
const CUP_LIVES = [1, 2, 3]
const DAILY_ROOM_CODE = 'JOUR'
const DAILY_SESSION = 600
/** Cup: once someone has finished a round, the others have this long (ms). */
const CUP_GRACE_MS = 30_000
/** Cup: the round's results, before the next one (ms). */
const CUP_BREAK_MS = 8_000
const COUNTDOWN_MS = 4000
const BOT_LEVELS = ['easy', 'medium', 'hard', 'expert']
/** Race: once someone has finished, the others have this long (ms). */
const RACE_GRACE_MS = 45_000
/** Race: longest race (ms). */
const RACE_MAX_MS = 20 * 60_000
/** How long the results stay up before the room is open again (ms); the daily room's next session starts then. */
const RESULTS_MS = 12_000
/** Trophies need at least this many people ranked. */
const TROPHY_FIELD = 2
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
    mode: c.mode === 'race' || c.mode === 'timeAttack' || c.mode === 'cup' ? c.mode : base.mode,
    map: typeof c.map === 'string' && c.map.length <= 800 ? c.map : base.map,
    duration: SESSION_DURATIONS.includes(/** @type {number} */ (c.duration)) ? /** @type {number} */ (c.duration) : base.duration,
    collisions: typeof c.collisions === 'boolean' ? c.collisions : base.collisions,
    lives: CUP_LIVES.includes(/** @type {number} */ (c.lives)) ? /** @type {number} */ (c.lives) : (base.lives ?? 1),
  }
}

/** Started all together from the grid: a race, a cup round. @param {RoomConfig['mode']} mode */
const gridMode = (mode) => mode === 'race' || mode === 'cup'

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
  account: null,
  out: false,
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
/** A cup under way (between its rounds too). @param {ServerRoom} room */
const cupOn = (room) => room.config.mode === 'cup' && room.cup !== null && !room.cup.over && room.phase !== 'waiting'

/**
 * @param {import('socket.io').Namespace | import('socket.io').Server} nsp
 * @param {{
 *   identify?: (socket: import('socket.io').Socket) => { id?: string, name?: string } | undefined,
 *   now?: () => number,
 *   claimDailyMap?: (date: string, map: string) => Promise<string>,
 *   onAwards?: (awards: import('./drive-trophies.js').TrophyAward[]) => unknown,
 *   dailyRoom?: boolean,
 * }} [options]
 */
export function attachDriveRooms(nsp, options = {}) {
  const now = options.now ?? Date.now
  /** @type {Map<string, ServerRoom>} */
  const rooms = new Map()

  /** @param {string} code @param {string} name @param {RoomConfig} config @param {string} hostId @returns {ServerRoom} */
  const newRoom = (code, name, config, hostId) => ({
    code,
    name,
    config,
    phase: 'waiting',
    players: new Map(),
    hostId,
    startAt: null,
    endAt: null,
    firstFinishAt: null,
    resultsUntil: 0,
    daily: null,
    cup: null,
    awards: [],
  })

  // The server's own room on the track of the day (no host: its sessions run by themselves).
  if (options.dailyRoom !== false) {
    const room = newRoom(DAILY_ROOM_CODE, 'Serveur du jour', { mode: 'timeAttack', map: '', duration: DAILY_SESSION, collisions: false, lives: 1 }, '')
    room.daily = dailyDate(now())
    rooms.set(room.code, room)
  }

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
      time: gridMode(room.config.mode) ? p.finishTime : p.best,
      gates: p.gates,
      splits: gridMode(room.config.mode) ? p.splits : [],
      finished: p.finishTime !== null,
      runs: p.runs,
      lastGateAt: p.lastGateAt,
    }))
    if (gridMode(room.config.mode)) {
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
    daily: room.daily,
    cup: room.cup,
    awards: room.awards,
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
    // Out of a cup under way: out of the cup.
    const cup = room.cup
    if (cup && cupOn(room) && (cup.lives[player.id] ?? 0) > 0) {
      cup.lives[player.id] = 0
      cup.out.push(player.id)
    }
    player.out = false
    if (room.daily !== null) {
      // The daily room stays; empty, it waits for the next driver.
      if (people(room).length === 0 && room.phase !== 'waiting') endSession(room, false)
      broadcast(room)
      return
    }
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
    if (room.phase !== 'running' || !gridMode(room.config.mode) || p.spectator || p.finishTime !== null) return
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
    if (gridMode(room.config.mode)) {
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

  /** Countdown to a race, a session, a cup round: everyone's run starts afresh. @param {ServerRoom} room */
  const startCountdown = (room) => {
    for (const p of room.players.values()) resetRun(p)
    room.phase = 'countdown'
    room.startAt = now() + COUNTDOWN_MS
    room.endAt = room.config.mode === 'timeAttack' ? room.startAt + room.config.duration * 1000 : null
    room.firstFinishAt = null
    room.awards = []
    if (room.cup) room.cup.lost = []
    broadcast(room)
  }

  /**
   * The trophies of a session (its ranking) or of a cup (its final order): only for people,
   * with at least TROPHY_FIELD of them ranked.
   * @param {ServerRoom} room @param {'session' | 'cup'} kind @param {Array<{ id: string, bot: boolean }>} order best first
   */
  const award = (room, kind, order) => {
    if (order.filter((s) => !s.bot).length < TROPHY_FIELD) return
    /** @type {import('./drive-trophies.js').TrophyAward[]} */
    const won = []
    order.forEach((s, i) => {
      const p = room.players.get(s.id)
      if (s.bot || !p) return
      const tier = placeTier(kind, i + 1, order.length)
      room.awards.push({ id: p.id, tier })
      const source = kind === 'cup' ? 'cup' : room.daily !== null ? 'dailyRoom' : room.config.mode === 'race' ? 'race' : 'timeAttack'
      won.push({ userId: p.account ?? p.name, name: p.name, tier, source, label: room.daily !== null ? `Serveur du jour, ${room.daily}` : room.name, rank: i + 1 })
    })
    if (won.length > 0 && options.onAwards) {
      Promise.resolve(options.onAwards(won)).catch((/** @type {unknown} */ error) => console.error('[drive] trophies', error))
    }
  }

  /** A cup round is over: the slowest lose a life, out at none left. @param {ServerRoom} room */
  const settleRound = (room) => {
    const cup = /** @type {NonNullable<ServerRoom['cup']>} */ (room.cup)
    const order = standings(room)
    // A quarter of the field each round (one at least), and everyone who did not finish;
    // never the round's winner.
    const count = Math.max(Math.max(1, Math.floor(order.length / 4)), order.filter((s) => !s.finished).length)
    const losers = order.slice(Math.max(1, order.length - count))
    cup.lost = losers.map((s) => s.id)
    for (const s of [...losers].reverse()) {
      cup.lives[s.id] = Math.max(0, (cup.lives[s.id] ?? 1) - 1)
      if (cup.lives[s.id] > 0) continue
      cup.out.push(s.id) // the slowest out first
      const p = room.players.get(s.id)
      if (p) {
        p.spectator = true
        p.out = true
      }
    }
    const left = drivers(room)
    if (left.length <= 1) {
      cup.over = true
      cup.winner = left[0]?.id ?? null
      const final = [...(cup.winner ? [cup.winner] : []), ...[...cup.out].reverse()]
      award(room, 'cup', final.map((id) => ({ id, bot: room.players.get(id)?.bot != null })))
    }
  }

  /** A session (or a race, a cup round) is over: the results. @param {ServerRoom} room */
  const showResults = (room) => {
    const t = now()
    room.phase = 'results'
    if (room.config.mode === 'cup' && room.cup) {
      settleRound(room)
      room.resultsUntil = t + (room.cup.over ? RESULTS_MS : CUP_BREAK_MS)
    } else {
      room.resultsUntil = t + RESULTS_MS
      award(room, 'session', standings(room).filter((s) => s.time !== null))
    }
    broadcast(room)
  }

  /** Back to the room (or, `next`: the daily room's next session, the cup's next round). @param {ServerRoom} room @param {boolean} next */
  const endSession = (room, next) => {
    if (next) return startCountdown(room)
    room.phase = 'waiting'
    room.startAt = null
    room.endAt = null
    room.awards = []
    for (const p of room.players.values()) {
      p.ready = p.bot !== null
      // The cup is over: everyone on the grid again (as many as fit).
      if (p.out) {
        p.out = false
        if (drivers(room).length < MAX_PLAYERS) p.spectator = false
      }
    }
    broadcast(room)
  }

  /** The daily room: a new day, a new track (the next game in posts it). @param {ServerRoom} room */
  const dailyRollover = (room) => {
    const today = dailyDate(now())
    if (room.daily === today) return false
    room.daily = today
    room.config = { ...room.config, map: '' }
    return true
  }

  /** The daily room drives itself: a session as soon as someone drives, the next one after the results. @param {ServerRoom} room */
  const dailyHasDrivers = (room) => drivers(room).some((p) => p.bot === null)

  // Phases move on with the clock.
  const tick = () => {
    const t = now()
    for (const room of rooms.values()) {
      if (room.phase === 'countdown' && t >= (room.startAt ?? 0)) {
        room.phase = 'running'
        broadcast(room)
      } else if (room.phase === 'running') {
        const field = drivers(room)
        const grace = room.config.mode === 'cup' ? CUP_GRACE_MS : RACE_GRACE_MS
        const over =
          room.config.mode === 'timeAttack'
            ? t >= (room.endAt ?? 0)
            : field.every((p) => p.finishTime !== null) || (room.firstFinishAt !== null && t >= room.firstFinishAt + grace) || t >= (room.startAt ?? 0) + RACE_MAX_MS
        if (over) showResults(room)
      } else if (room.phase === 'results' && t >= room.resultsUntil) {
        if (room.daily !== null) {
          const changed = dailyRollover(room)
          endSession(room, !changed && dailyHasDrivers(room))
        } else {
          const nextRound = room.config.mode === 'cup' && !!room.cup && !room.cup.over && drivers(room).length > 0
          if (nextRound && room.cup) room.cup.round++
          endSession(room, nextRound)
        }
      } else if (room.phase === 'waiting' && room.daily !== null) {
        if (dailyRollover(room)) broadcast(room)
        else if (room.config.map && dailyHasDrivers(room)) startCountdown(room)
      }
    }
  }
  const timer = setInterval(tick, 200)
  timer.unref?.()

  nsp.on('connection', (socket) => {
    const identity = options.identify?.(socket) ?? {}
    const player = newPlayer(identity.id ?? randomUUID(), identity.name ?? 'Pilote')
    player.account = identity.id ?? null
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
        .filter((r) => r.daily !== null || drivers(r).length < MAX_PLAYERS || spectators(r).length < MAX_SPECTATORS)
        .map((r) => ({ code: r.code, name: r.name, mode: r.config.mode, map: r.config.map, players: drivers(r).length, spectators: spectators(r).length, phase: r.phase, daily: r.daily !== null }))
      reply(ack, { ok: true, rooms: list })
    })

    socket.on('create', (raw, ack) => {
      const data = record(raw)
      const config = sanitizeConfig(data.config, { mode: 'race', map: 'seed=flopo', duration: 300, collisions: false, lives: 1 })
      const room = newRoom(newCode(), text(data.name, 24, `Salon de ${player.name}`), config, player.id)
      rooms.set(room.code, room)
      joinRoom(socket, player, room, false)
      reply(ack, { ok: true, room: snapshot(room) })
    })

    socket.on('join', (code, ack) => {
      const room = rooms.get(text(code, 8, '').toUpperCase())
      if (!room) return fail(ack, 'Salon introuvable')
      if (room.players.has(player.id)) return reply(ack, { ok: true, room: snapshot(room) })
      // A race or a cup under way, or a full grid: in the stands.
      const spectator = (gridMode(room.config.mode) && (racing(room) || cupOn(room))) || drivers(room).length >= MAX_PLAYERS
      if (spectator && spectators(room).length >= MAX_SPECTATORS) return fail(ack, 'Salon complet')
      joinRoom(socket, player, room, spectator)
      reply(ack, { ok: true, room: snapshot(room) })
    })

    socket.on('leave', () => leaveRoom(socket, player))

    socket.on('dailyMap', async (raw, ack) => {
      const room = player.room
      if (!room || room.daily === null) return fail(ack, 'Pas dans le salon du jour')
      const data = record(raw)
      if (data.date !== room.daily) return fail(ack, 'La piste du jour a changé : recharge la page')
      if (typeof data.map !== 'string' || !data.map.startsWith('seed=') || data.map.length > 800) return fail(ack, 'Carte invalide')
      if (!room.config.map) {
        const date = room.daily
        let map = data.map
        try {
          if (options.claimDailyMap) map = await options.claimDailyMap(date, data.map)
        } catch (error) {
          console.error('[drive] daily map', error)
        }
        // (Unless another game got there first, or the day changed meanwhile.)
        if (room.daily === date && !room.config.map) {
          room.config = { ...room.config, map }
          broadcast(room)
        }
      }
      reply(ack, { ok: true })
    })

    socket.on('spectate', (on, ack) => {
      const room = player.room
      if (!room) return fail(ack, 'Pas dans un salon')
      const watch = on === true
      if (watch === player.spectator) return reply(ack, { ok: true })
      if (watch && spectators(room).length >= MAX_SPECTATORS) return fail(ack, 'Trop de spectateurs')
      if (!watch && player.out) return fail(ack, 'Éliminé : tu reprendras le volant à la prochaine coupe')
      if (!watch && room.phase !== 'waiting' && (gridMode(room.config.mode) || room.daily === null)) return fail(ack, 'Tu prendras le volant à la fin de la course')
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
      room.cup =
        room.config.mode === 'cup'
          ? {
              round: 1,
              lives: Object.fromEntries(field.map((p) => [p.id, room.config.lives])),
              lost: [],
              out: [],
              names: Object.fromEntries(field.map((p) => [p.id, p.name])),
              winner: null,
              over: false,
            }
          : null
      startCountdown(room)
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
