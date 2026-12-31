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
 * each round, out at none left, until one is left); a knockout (laps of a circuit: the last
 * ones go out at the end of each, until one is left); a hunt (spread evenly round a loop:
 * whoever is overtaken goes out, until one is left). The daily room (code JOUR) is the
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
 * @property {boolean} out cup, knockout, hunt: eliminated (watches until it is over)
 * @property {number | null} finishTime race finish (s)
 * @property {number | null} best time attack best run (s)
 * @property {number} gates
 * @property {number[]} splits race: time at each gate crossed (s)
 * @property {number} runs
 * @property {number} covered knockout, hunt: driven along the road since the start (m)
 * @property {number} coveredAt server time when that came in (ms)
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
 * @property {import('../src/net/protocol.ts').SurvivalState | null} survival
 * @property {{ length: number, gates: number }} lap the map's lap: its length (m), its gates (told by the host at the start)
 * @property {number | null} cutAt knockout: enough drivers are over the line, the last ones go out then (ms)
 * @property {import('../src/net/protocol.ts').Award[]} awards trophies won in the session just over
 */

// Keep in step with src/net/protocol.ts.
const PROTOCOL_VERSION = 5
const ROOM_MODES = ['race', 'timeAttack', 'cup', 'knockout', 'hunt']
const MAX_PLAYERS = 8
const MAX_SPECTATORS = 8
const SESSION_DURATIONS = [180, 300, 600]
const CUP_LIVES = [1, 2, 3]
const PRESSURES = [60, 120, 180, 0]
const DEFAULT_PRESSURE = 120
/** How many go out, by how many are left (from 2 to a full grid): a quarter of them in a cup, one by one in a knockout. */
const DEFAULT_CUTS = { cup: [1, 1, 1, 1, 1, 1, 2], knockout: [1, 1, 1, 1, 1, 1, 1] }
const DAILY_ROOM_CODE = 'JOUR'
const DAILY_SESSION = 600
/** Cup: once someone has finished a round, the others have this long (ms). */
const CUP_GRACE_MS = 30_000
/** Cup: the round's results, before the next one (ms). */
const CUP_BREAK_MS = 8_000
/**
 * Knockout: once enough drivers are over the line, this long for the others' crossings to
 * come in (ms): the times decide, not the connections.
 */
const CUT_DELAY_MS = 700
/** Knockout: once the first has finished a lap, those still on it have this long (ms). */
const LAP_GRACE_MS = 90_000
/** The longest a knockout and a hunt last (ms): up to 7 laps, or 7 times the wait for a catch. */
const KNOCKOUT_MAX_MS = 45 * 60_000
const HUNT_MAX_MS = 30 * 60_000
/** Hunt: overtaken once the one behind is this far ahead (m): a car's length, more than their connections may be out by. */
const OVERTAKEN = 4
/** Hunt: the fastest a car can gain ground (m/s), and what one report may be off by (m). */
const COVERED_SPEED = 130
const COVERED_SLACK = 80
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
  const cuts = record(c.cuts)
  return {
    mode: ROOM_MODES.includes(/** @type {string} */ (c.mode)) ? /** @type {RoomConfig['mode']} */ (c.mode) : base.mode,
    map: typeof c.map === 'string' && c.map.length <= 800 ? c.map : base.map,
    duration: SESSION_DURATIONS.includes(/** @type {number} */ (c.duration)) ? /** @type {number} */ (c.duration) : base.duration,
    collisions: typeof c.collisions === 'boolean' ? c.collisions : base.collisions,
    lives: CUP_LIVES.includes(/** @type {number} */ (c.lives)) ? /** @type {number} */ (c.lives) : (base.lives ?? 1),
    cuts: { cup: sanitizeCuts(cuts.cup, base.cuts.cup), knockout: sanitizeCuts(cuts.knockout, base.cuts.knockout) },
    pressure: PRESSURES.includes(/** @type {number} */ (c.pressure)) ? /** @type {number} */ (c.pressure) : base.pressure,
  }
}

/** At least one goes out, never everyone. @param {unknown} raw @param {readonly number[]} base @returns {readonly number[]} */
function sanitizeCuts(raw, base) {
  if (!Array.isArray(raw) || raw.length !== base.length) return base
  return raw.map((n, i) => (Number.isInteger(n) ? Math.min(i + 1, Math.max(1, n)) : base[i]))
}

/** How many go out with so many left. @param {readonly number[]} cuts @param {number} left */
const cutFor = (cuts, left) => (left < 2 ? 0 : Math.min(left - 1, Math.max(1, cuts[left - 2] ?? 1)))

/** Everyone starts at the same GO and drives one race: all but time attack. @param {RoomConfig['mode']} mode */
const gridMode = (mode) => mode !== 'timeAttack'
/** Drivers go out during the race, until one is left. @param {RoomConfig['mode']} mode */
const survivalMode = (mode) => mode === 'knockout' || mode === 'hunt'

/** @param {unknown} raw @returns {CarState | null} */
function sanitizeState(raw) {
  const s = record(raw)
  if (!finite(s.at) || !numbers(s.p, 3) || !numbers(s.q, 4) || !finite(s.s) || !numbers(s.w, 4)) return null
  return /** @type {CarState} */ ({ at: s.at, p: s.p, q: s.q, s: s.s, w: s.w, ...(finite(s.d) ? { d: s.d } : {}) })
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
  covered: 0,
  coveredAt: 0,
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
  p.covered = 0
  p.coveredAt = 0
  p.lastGateAt = 0
}

/** The cars on the grid (people and bots), in grid order. @param {ServerRoom} room */
const drivers = (room) => [...room.players.values()].filter((p) => !p.spectator)
/** Who starts where: in grid order; in a hunt, drawn each time (not always the same one behind you). @param {RoomConfig['mode']} mode @param {ServerPlayer[]} field */
const startOrder = (mode, field) => {
  const ids = field.map((p) => p.id)
  if (mode === 'hunt') {
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[ids[i], ids[j]] = [ids[j], ids[i]]
    }
  }
  return ids
}
/** @param {ServerRoom} room */
const spectators = (room) => [...room.players.values()].filter((p) => p.spectator)
/** @param {ServerRoom} room */
const people = (room) => [...room.players.values()].filter((p) => !p.bot)
/** @param {ServerRoom} room */
const racing = (room) => room.phase === 'countdown' || room.phase === 'running'
/** A cup under way (between its rounds too). @param {ServerRoom} room */
const cupOn = (room) => room.config.mode === 'cup' && room.cup !== null && !room.cup.over && room.phase !== 'waiting'
/** A knockout or a hunt under way. @param {ServerRoom} room */
const survivalOn = (room) => survivalMode(room.config.mode) && room.survival !== null && !room.survival.over && racing(room)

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
    survival: null,
    lap: { length: 0, gates: 0 },
    cutAt: null,
    awards: [],
  })

  // The server's own room on the track of the day (no host: its sessions run by themselves).
  if (options.dailyRoom !== false) {
    const room = newRoom(DAILY_ROOM_CODE, 'Serveur du jour', { mode: 'timeAttack', map: '', duration: DAILY_SESSION, collisions: false, lives: 1, cuts: DEFAULT_CUTS, pressure: DEFAULT_PRESSURE }, '')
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
      covered: Math.round(p.covered),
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
    survival: room.survival,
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
    giveUp(room, player)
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
      if (racing(room)) {
        for (const p of [...room.players.values()]) {
          if (!p.bot) continue
          room.players.delete(p.id)
          giveUp(room, p)
        }
      }
    }
    if (!settleSurvival(room)) broadcast(room)
  }

  /** Gone from a cup, a knockout or a hunt under way (left the room, or the wheel): out of it. @param {ServerRoom} room @param {ServerPlayer} player */
  const giveUp = (room, player) => {
    const cup = room.cup
    if (cup && cupOn(room) && (cup.lives[player.id] ?? 0) > 0) {
      cup.lives[player.id] = 0
      cup.out.push(player.id)
    }
    if (survivalOn(room)) knockOut(room, [player], 'left')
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
    checkLap(room)
    broadcast(room)
  }

  // ── Knockout and hunt: who goes out.

  /** How far a driver has come (knockout, hunt), when plausible. @param {ServerRoom} room @param {ServerPlayer} p @param {unknown} raw */
  const cover = (room, p, raw) => {
    if (room.phase !== 'running' || !survivalMode(room.config.mode) || p.spectator || !finite(raw)) return
    const t = now()
    const since = (t - (p.coveredAt || (room.startAt ?? t))) / 1000
    if (raw < -200 || raw > p.covered + COVERED_SPEED * since + COVERED_SLACK) return
    p.covered = raw
    p.coveredAt = t
  }

  /**
   * Hunt: who chases each driver still in (the next one behind round the loop), and how far
   * behind it is (m).
   * @param {ServerRoom} room @returns {Map<string, { by: ServerPlayer, gap: number }>}
   */
  const hunters = (room) => {
    const found = new Map()
    const { order } = room.survival ?? { order: [] }
    const n = order.length
    const left = new Map(drivers(room).map((p) => [p.id, p]))
    order.forEach((id, slot) => {
      const prey = left.get(id)
      if (!prey) return
      for (let k = 1; k < n; k++) {
        const by = left.get(order[(slot - k + n) % n])
        if (!by) continue
        found.set(id, { by, gap: (k * room.lap.length) / n + prey.covered - by.covered })
        break
      }
    })
    return found
  }

  /**
   * These drivers go out together, the best placed first: they watch the rest.
   * @param {ServerRoom} room @param {ServerPlayer[]} losers @param {import('../src/net/protocol.ts').Fallen['why']} why @param {string | null} [by]
   */
  const knockOut = (room, losers, why, by = null) => {
    const survival = /** @type {NonNullable<ServerRoom['survival']>} */ (room.survival)
    for (const p of [...losers].reverse()) {
      if (!survival.order.includes(p.id) || survival.out.some((f) => f.id === p.id)) continue
      const place = survival.order.length - survival.out.length
      survival.out.push({ id: p.id, name: p.name, bot: p.bot !== null, place, time: Math.max(0, elapsed(room)), lap: survival.lap, why, by })
      p.spectator = true
      p.out = true
    }
    survival.cut = cutFor(room.config.cuts.knockout, drivers(room).length)
    // (someone went out: the most threatened one is given time again)
    if (room.config.mode === 'hunt' && room.config.pressure > 0) room.endAt = Math.max(now(), room.startAt ?? 0) + room.config.pressure * 1000
  }

  /** One left (or nobody): the results; whether it is over. @param {ServerRoom} room */
  const settleSurvival = (room) => {
    if (!survivalOn(room) || drivers(room).length > 1) return false
    showResults(room)
    return true
  }

  /** Knockout: how many gates make the lap being raced. @param {ServerRoom} room */
  const lapGates = (room) => (room.survival?.lap ?? 1) * room.lap.gates

  /** Knockout: enough drivers have finished the lap: the last ones go out in a moment. @param {ServerRoom} room */
  const checkLap = (room) => {
    if (room.config.mode !== 'knockout' || !survivalOn(room) || room.cutAt !== null) return
    const field = drivers(room)
    const over = field.filter((p) => p.gates >= lapGates(room))
    if (over.length >= field.length - cutFor(room.config.cuts.knockout, field.length)) room.cutAt = now() + CUT_DELAY_MS
  }

  /** Knockout: the end of a lap: the last ones over the line (or not yet) go out. @param {ServerRoom} room @param {number} count */
  const endLap = (room, count) => {
    const survival = /** @type {NonNullable<ServerRoom['survival']>} */ (room.survival)
    const gates = lapGates(room)
    const time = (/** @type {ServerPlayer} */ p) => (p.gates >= gates ? p.splits[gates - 1] : Infinity)
    const field = drivers(room).sort((a, b) => time(a) - time(b) || b.gates - a.gates || b.covered - a.covered)
    room.cutAt = null
    knockOut(room, field.slice(Math.max(1, field.length - count)), 'last')
    survival.lap++
    if (settleSurvival(room)) return
    checkLap(room)
    broadcast(room)
  }

  /** Knockout and hunt, now and then: a lap over, someone overtaken, the time up. @param {ServerRoom} room @param {number} t */
  const watchSurvival = (room, t) => {
    const { mode, cuts, pressure } = room.config
    const field = drivers(room)
    if (field.length <= 1 || t >= (room.startAt ?? 0) + (mode === 'knockout' ? KNOCKOUT_MAX_MS : HUNT_MAX_MS)) return showResults(room)
    if (mode === 'knockout') {
      if (room.cutAt !== null) {
        if (t >= room.cutAt) endLap(room, cutFor(cuts.knockout, field.length))
        return
      }
      // Someone stopped, or hopelessly far behind: the others do not wait for them for ever.
      const gates = lapGates(room)
      const over = field.filter((p) => p.gates >= gates)
      const first = Math.min(...over.map((p) => p.splits[gates - 1]))
      if (over.length > 0 && elapsed(room) * 1000 > first * 1000 + LAP_GRACE_MS) endLap(room, field.length - over.length)
      return
    }
    // Hunt: one after the other (the next hunter changes with each one out).
    let caught = false
    for (;;) {
      const chased = [...hunters(room)].sort(([, a], [, b]) => a.gap - b.gap)[0]
      if (!chased) break
      const [id, { by, gap }] = chased
      const late = pressure > 0 && t >= (room.endAt ?? Infinity)
      if (gap > -OVERTAKEN && !late) break
      const prey = room.players.get(id)
      if (!prey) break
      knockOut(room, [prey], gap > -OVERTAKEN ? 'threatened' : 'overtaken', by.name)
      caught = true
    }
    if (caught && !settleSurvival(room)) broadcast(room)
  }

  /**
   * A finish (race) or a run (time attack) of a driver; the refusal, or null once counted.
   * @param {ServerRoom} room @param {ServerPlayer} p @param {unknown} raw @returns {string | null}
   */
  const finish = (room, p, raw) => {
    const time = record(raw).time
    if (p.spectator) return 'Les spectateurs ne courent pas'
    if (survivalMode(room.config.mode)) return 'Pas de ligne d’arrivée dans ce mode'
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
    const { mode, duration, pressure } = room.config
    room.endAt = mode === 'timeAttack' ? room.startAt + duration * 1000 : mode === 'hunt' && pressure > 0 ? room.startAt + pressure * 1000 : null
    room.firstFinishAt = null
    room.cutAt = null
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
      const source = room.daily !== null ? 'dailyRoom' : room.config.mode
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
    // As many as the host set for a field this size, and everyone who did not finish; never
    // the round's winner.
    const count = Math.max(cutFor(room.config.cuts.cup, order.length), order.filter((s) => !s.finished).length)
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
    } else if (survivalMode(room.config.mode) && room.survival) {
      // The one left (the time up: the first of them), then the last out first.
      const { survival } = room
      const left = drivers(room).sort((a, b) => b.covered - a.covered)
      survival.over = true
      survival.winner = left[0]?.id ?? null
      room.endAt = null
      room.resultsUntil = t + RESULTS_MS
      award(room, 'session', [...left.map((p) => ({ id: p.id, bot: p.bot !== null })), ...[...survival.out].reverse()])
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
      } else if (room.phase === 'running' && survivalMode(room.config.mode)) {
        watchSurvival(room, t)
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
      const config = sanitizeConfig(data.config, { mode: 'race', map: 'seed=flopo', duration: 300, collisions: false, lives: 1, cuts: DEFAULT_CUTS, pressure: DEFAULT_PRESSURE })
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
      if (!watch && player.out) return fail(ack, `Éliminé : tu reprendras le volant à la ${room.config.mode === 'cup' ? 'prochaine coupe' : 'prochaine course'}`)
      if (!watch && room.phase !== 'waiting' && (gridMode(room.config.mode) || room.daily === null)) return fail(ack, 'Tu prendras le volant à la fin de la course')
      if (!watch && drivers(room).length >= MAX_PLAYERS) return fail(ack, 'La grille est complète')
      if (watch) giveUp(room, player)
      player.spectator = watch
      player.ready = false
      resetRun(player)
      reply(ack, { ok: true })
      if (!settleSurvival(room)) broadcast(room)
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

    socket.on('start', (raw, answer) => {
      const ack = typeof raw === 'function' ? raw : answer
      const room = player.room
      if (!room || room.hostId !== player.id) return fail(ack, 'Seul l’hôte peut lancer')
      if (room.phase !== 'waiting') return fail(ack, 'Déjà lancé')
      const field = drivers(room)
      if (field.length === 0) return fail(ack, 'Personne sur la grille : ajoute un bot ou prends le volant')
      if (field.some((p) => p.bot === null && p.id !== room.hostId && !p.ready)) return fail(ack, 'Tout le monde n’est pas prêt')
      if (survivalMode(room.config.mode)) {
        if (field.length < 2) return fail(ack, 'Il faut au moins deux pilotes : ajoute un bot')
        if (!/(^|&)mode=circuit(&|$)/.test(room.config.map)) return fail(ack, 'Ce mode se court sur un circuit')
        const lap = record(raw)
        if (!finite(lap.length) || lap.length < 200 || lap.length > 30_000 || !Number.isInteger(lap.gates) || /** @type {number} */ (lap.gates) < 1) return fail(ack, 'La carte n’est pas encore prête')
        room.lap = { length: lap.length, gates: /** @type {number} */ (lap.gates) }
      }
      room.survival = survivalMode(room.config.mode)
        ? { order: startOrder(room.config.mode, field), lap: 1, cut: cutFor(room.config.cuts.knockout, field.length), out: [], winner: null, over: false }
        : null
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
      cover(room, player, state.d)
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
      for (const entry of raw.slice(0, MAX_PLAYERS + 1)) {
        // (the host's own car, or drone, comes with its bots)
        const car = !Array.isArray(entry) ? null : entry[0] === player.id ? player : myBot(entry[0])
        const state = car ? sanitizeState(entry[1]) : null
        if (!car || !state) continue
        cover(room, car, state.d)
        states.push([car.id, state])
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
