// Copy of flopodrive/server/drive-daily.js (github.com/cassoule/flopodrive), embedded like
// drive-rooms.js. Copy it again after each change of the track of the day's rules.

/**
 * FlopoDrive — track of the day: the rules of the global leaderboard. Plain JavaScript
 * with no dependency (like drive-rooms.js): the storage is passed in, so the dev server
 * keeps it in memory and flopobot_v2 in its database (Prisma).
 *
 *   const daily = createDriveDaily(store)
 *   await daily.today(userId)            → the day: date, map, leaderboard, my run, yesterday's podium
 *   await daily.day('2026-12-05', userId) → a past day (frozen leaderboard)
 *   await daily.submit(userId, body)     → posts a finished run (keeps the player's best)
 *   await daily.ghost(date, userId)      → a player's best run, to race against its ghost
 *
 * The map of the day is chosen by the game (src/race/daily.ts, a pure function of the
 * date); the server keeps the first map posted for a date, so every run of the day is on
 * the same track even if a game update would pick another one. A day's leaderboard
 * freezes when the next day begins (midnight, Paris): runs are only taken for today.
 *
 * Errors are thrown as `DailyError` with an HTTP status and a message for the player.
 */

export const DAILY_TIME_ZONE = 'Europe/Paris'
/** Leaderboard rows returned. */
export const LEADERBOARD_SIZE = 50
/** Plausible race times (ms): the tracks of the day take 30 s to 1 min. */
const MIN_TIME = 8_000
const MAX_TIME = 15 * 60_000
/** Longest ghost kept (characters, ≈ 1 KB per second of driving). */
const MAX_GHOST = 400_000
const CAR_IDS = ['rally', 'roadster', 'muscle', 'gt', 'buggy', 'tractor']

/**
 * @typedef {object} DailyDay
 * @property {number | string} id
 * @property {string} date YYYY-MM-DD
 * @property {string | null} map the map's query string (seed + settings), once known
 *
 * @typedef {object} DailyRun
 * @property {string} userId
 * @property {string} name
 * @property {string | null} [avatar]
 * @property {number} time ms
 * @property {number[]} splits ms, at each gate after the start
 * @property {string} car
 * @property {object | null} appearance
 * @property {string | null} ghost
 * @property {number} runs finished runs that day
 * @property {number} setAt when the best was set (ms since 1970)
 *
 * @typedef {object} DailyStore
 * @property {(date: string) => Promise<DailyDay>} day the day, created if needed
 * @property {(date: string) => Promise<DailyDay | null>} find the day, if it exists
 * @property {(before: string) => Promise<DailyDay | null>} previous the last day before this date that had runs
 * @property {(day: DailyDay, map: string) => Promise<string>} claimMap sets the map if not set yet; returns the day's map
 * @property {(day: DailyDay, userId: string) => Promise<DailyRun | null>} run a player's best run (with its ghost)
 * @property {(day: DailyDay, userId: string, run: Omit<DailyRun, 'name' | 'avatar' | 'runs'> | null) => Promise<void>} save stores a new best (or, with null, only counts one more run)
 * @property {(day: DailyDay, limit: number) => Promise<DailyRun[]>} top best runs, fastest first (ties: the first to set it), without ghosts
 * @property {(day: DailyDay, time: number, setAt: number) => Promise<number>} ahead how many runs beat this one
 * @property {(day: DailyDay) => Promise<number>} players how many players have a time
 * @property {(before: string) => Promise<DailyDay[]>} unsettled the days before this date with runs whose trophies are not given yet (see drive-trophies.js)
 * @property {(day: DailyDay) => Promise<boolean>} settle marks the day's trophies given; false if they already were
 */

export class DailyError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message)
    /** HTTP status. */
    this.status = status
  }
}

/** Today's date in Paris, YYYY-MM-DD. */
export function dailyDate(now = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: DAILY_TIME_ZONE }).format(new Date(now))
}

/** When the next day begins (ms since 1970): the next midnight in Paris. */
export function nextDailyAt(now = Date.now()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: DAILY_TIME_ZONE, hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' })
      .formatToParts(new Date(now))
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, Number(p.value)]),
  )
  const elapsed = ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000 + (now % 1000)
  const next = now - elapsed + 24 * 3600 * 1000
  // A daylight saving change tonight: the day is an hour shorter or longer.
  if (dailyDate(next) === dailyDate(now)) return next + 3600 * 1000
  if (dailyDate(next - 3600 * 1000) !== dailyDate(now)) return next - 3600 * 1000
  return next
}

/** @param {unknown} v @returns {v is string} */
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

/** A row of the leaderboard, as sent to the game. @param {DailyRun} run @param {number} rank */
const publicRun = (run, rank) => ({
  rank,
  userId: run.userId,
  name: run.name,
  avatar: run.avatar ?? null,
  time: run.time,
  car: run.car,
  appearance: run.appearance ?? null,
  runs: run.runs,
  setAt: run.setAt,
})

/** @param {DailyStore} store @param {{ now?: () => number }} [options] */
export function createDriveDaily(store, { now = () => Date.now() } = {}) {
  /** The leaderboard of a day and the player's own place. @param {DailyDay} day @param {string | null} userId */
  async function board(day, userId) {
    const rows = await store.top(day, LEADERBOARD_SIZE)
    const leaderboard = rows.map((r, i) => publicRun(r, i + 1))
    let me = leaderboard.find((r) => r.userId === userId) ?? null
    if (!me && userId) {
      const own = await store.run(day, userId)
      if (own) me = publicRun(own, (await store.ahead(day, own.time, own.setAt)) + 1)
    }
    return { date: day.date, map: day.map, leaderboard, me, players: await store.players(day) }
  }

  return {
    /** @param {string | null} userId */
    async today(userId) {
      const t = now()
      const date = dailyDate(t)
      const day = await store.day(date)
      const previous = await store.previous(date)
      const yesterday = previous ? await store.top(previous, 3) : []
      return {
        ...(await board(day, userId)),
        endsAt: nextDailyAt(t),
        serverNow: t,
        previous: previous && yesterday.length ? { date: previous.date, map: previous.map, podium: yesterday.map((r, i) => publicRun(r, i + 1)) } : null,
      }
    },

    /** @param {string} date @param {string | null} userId */
    async day(date, userId) {
      if (!isDate(date)) throw new DailyError(400, 'Date invalide.')
      const day = await store.find(date)
      if (!day) throw new DailyError(404, 'Pas de piste du jour à cette date.')
      return { ...(await board(day, userId)), frozen: date !== dailyDate(now()) }
    },

    /** @param {string} userId @param {any} body */
    async submit(userId, body) {
      const { date, map, time, splits, car, appearance, ghost } = body ?? {}
      if (!isDate(date) || typeof map !== 'string' || map.length > 1000 || !map.startsWith('seed=')) throw new DailyError(400, 'Run invalide.')
      // The leaderboard of a past day is frozen.
      if (date !== dailyDate(now())) throw new DailyError(409, 'La piste du jour a changé : ce temps ne compte plus pour le classement.')
      if (!Number.isInteger(time) || time < MIN_TIME || time > MAX_TIME) throw new DailyError(400, 'Temps invalide.')
      if (
        !Array.isArray(splits) ||
        splits.length < 1 ||
        splits.length > 100 ||
        !splits.every((s, i) => Number.isInteger(s) && s > 0 && (i === 0 || s >= splits[i - 1])) ||
        Math.abs(splits[splits.length - 1] - time) > 20
      ) {
        throw new DailyError(400, 'Temps intermédiaires invalides.')
      }
      if (!CAR_IDS.includes(car)) throw new DailyError(400, 'Voiture inconnue.')
      if (ghost !== undefined && ghost !== null && (typeof ghost !== 'string' || ghost.length > MAX_GHOST)) throw new DailyError(400, 'Fantôme invalide.')

      const day = await store.day(date)
      const dayMap = await store.claimMap(day, map)
      if (dayMap !== map) throw new DailyError(409, 'Ta version du jeu n’a pas la même piste du jour que le serveur : recharge la page.')

      const previous = await store.run(day, userId)
      const improved = !previous || time < previous.time
      const setAt = now()
      if (improved) {
        await store.save(day, userId, {
          userId,
          time,
          splits,
          car,
          appearance: appearance && typeof appearance === 'object' ? appearance : null,
          ghost: ghost ?? null,
          setAt,
        })
      } else await store.save(day, userId, null)
      const best = improved || !previous ? time : previous.time
      const rank = (await store.ahead(day, best, improved || !previous ? setAt : previous.setAt)) + 1
      return { improved, best, previousBest: previous?.time ?? null, rank, players: await store.players(day) }
    },

    /** @param {string} date @param {string} userId */
    async ghost(date, userId) {
      if (!isDate(date) || typeof userId !== 'string') throw new DailyError(400, 'Requête invalide.')
      const day = await store.find(date)
      const run = day && (await store.run(day, userId))
      if (!run?.ghost) throw new DailyError(404, 'Pas de fantôme pour ce pilote.')
      return { userId: run.userId, name: run.name, time: run.time, splits: run.splits, car: run.car, appearance: run.appearance, ghost: run.ghost }
    },
  }
}

/**
 * A DailyStore kept in memory (dev server, tests). `names`: userId → display name.
 * @param {(id: string) => string} [names]
 * @returns {DailyStore}
 */
export function memoryDailyStore(names = (id) => id) {
  /** @typedef {DailyDay & { runs: Map<string, DailyRun> }} MemoryDay */
  /** @type {Map<string, MemoryDay>} */
  const days = new Map()
  /** Days whose trophies were given. @type {Set<string>} */
  const settled = new Set()
  /** @param {DailyDay} day */
  const runsOf = (day) => /** @type {MemoryDay} */ (day).runs
  /** @param {DailyDay} day */
  const sorted = (day) => [...runsOf(day).values()].sort((a, b) => a.time - b.time || a.setAt - b.setAt)
  return {
    async day(date) {
      let day = days.get(date)
      if (!day) days.set(date, (day = { id: date, date, map: null, runs: new Map() }))
      return day
    },
    async find(date) {
      return days.get(date) ?? null
    },
    async previous(before) {
      const dates = [...days.values()].filter((d) => d.date < before && d.runs.size > 0).map((d) => d.date).sort()
      return dates.length ? (days.get(dates[dates.length - 1]) ?? null) : null
    },
    async claimMap(day, map) {
      day.map ??= map
      return day.map
    },
    async run(day, userId) {
      return runsOf(day).get(userId) ?? null
    },
    async save(day, userId, run) {
      const runs = runsOf(day)
      const old = runs.get(userId)
      if (!run) {
        if (old) old.runs++
        return
      }
      runs.set(userId, { ...run, name: names(userId), avatar: null, runs: (old?.runs ?? 0) + 1 })
    },
    async top(day, limit) {
      return sorted(day).slice(0, limit).map(({ ghost: _, ...r }) => ({ ...r, ghost: null }))
    },
    async ahead(day, time, setAt) {
      return sorted(day).filter((r) => r.time < time || (r.time === time && r.setAt < setAt)).length
    },
    async players(day) {
      return runsOf(day).size
    },
    async unsettled(before) {
      return [...days.values()].filter((d) => d.date < before && d.runs.size > 0 && !settled.has(d.date))
    },
    async settle(day) {
      if (settled.has(day.date)) return false
      settled.add(day.date)
      return true
    },
  }
}
