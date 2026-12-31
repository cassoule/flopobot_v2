// Copy of flopodrive/server/drive-trophies.js (github.com/cassoule/flopodrive), embedded like
// drive-rooms.js. Copy it again after each change of the trophies' rules.

/**
 * FlopoDrive — trophies, like Trackmania's: tier 1 (bronze) to tier 5 (the top of a track
 * of the day). Plain JavaScript with no dependency (like drive-rooms.js and
 * drive-daily.js): the storage is passed in, so the dev server keeps them in memory and
 * flopobot_v2 in its database (Prisma).
 *
 *   const trophies = createDriveTrophies(store)
 *   await trophies.award([{ userId, name, tier, source, label }])  → won (a session, a cup, a day)
 *   await trophies.summary(userId)          → my trophies by tier, my points, the last ones won
 *   await trophies.leaderboard()            → the players with the most points
 *   await trophies.settleDaily(dailyStore)  → the days over and not settled yet: their final
 *                                             ranking gives its trophies (once)
 *   await trophies.awardMedal({ userId, name, date, medal }) → the medal reached on a track
 *                                             of the day (and those below it): their trophies, once a day
 *
 * Won:
 * - multiplayer session (race, time attack, knockout, hunt, the daily room's sessions), at
 *   least two people ranked: the winner tier 3, the first half tier 2, the others tier 1;
 * - cup, at least two people at the start: the winner tier 4, the first half tier 3, the
 *   others tier 2;
 * - track of the day, its final ranking (at midnight): 1st tier 5, podium tier 4 (with fewer
 *   than 5 players, one tier less), top 10 % (5 at least) tier 3, first half tier 2, the
 *   others tier 1.
 * - track of the day, the medals (bronze, silver, gold, Flopo) of a run: each medal reached
 *   that day, once, bronze and silver tier 1, gold and Flopo tier 2 (a run straight to the
 *   Flopo medal gets the four).
 * One trophy per player per event, of the best tier reached (bar the medals: one each).
 */

/** What a trophy of each tier is worth (index: tier − 1). Keep in step with src/net/protocol.ts. */
export const TROPHY_POINTS = [1, 3, 10, 30, 100]
/** Rows of the trophy leaderboard, and recent trophies listed. */
const LEADERBOARD_SIZE = 20
const RECENT = 8

/** The medals of a track of the day, the lowest first, and the tier of their trophy. */
export const MEDAL_IDS = ['bronze', 'silver', 'gold', 'flopo']
/** @type {Record<string, 1 | 2>} */
const MEDAL_TIERS = { bronze: 1, silver: 1, gold: 2, flopo: 2 }
/** A medal's trophy keeps its medal in `rank`: 1 Flopo, 2 gold, 3 silver, 4 bronze. */
const medalRank = (/** @type {string} */ medal) => MEDAL_IDS.length - MEDAL_IDS.indexOf(medal)

/**
 * @typedef {'race' | 'timeAttack' | 'cup' | 'knockout' | 'hunt' | 'dailyRoom' | 'daily' | 'medal'} TrophySource
 *
 * @typedef {object} TrophyAward
 * @property {string} userId
 * @property {string} name shown in the leaderboard (the store may know better)
 * @property {1 | 2 | 3 | 4 | 5} tier
 * @property {TrophySource} source
 * @property {string} label the room's name, or the date of the track of the day
 * @property {number} [rank]
 *
 * @typedef {object} TrophyRow
 * @property {1 | 2 | 3 | 4 | 5} tier
 * @property {TrophySource} source
 * @property {string} label
 * @property {number | null} rank
 * @property {number} at ms since 1970
 *
 * @typedef {object} TrophyTotals
 * @property {string} userId
 * @property {string} name
 * @property {number[]} tiers trophies of each tier (index: tier − 1)
 *
 * @typedef {object} TrophyStore
 * @property {(awards: Array<TrophyAward & { at: number }>) => Promise<void>} add
 * @property {(userId: string) => Promise<number[]>} tiers a player's trophies by tier
 * @property {(userId: string, limit: number) => Promise<TrophyRow[]>} recent last won first
 * @property {() => Promise<TrophyTotals[]>} totals everyone with a trophy
 * @property {(userId: string, source: TrophySource, label: string) => Promise<Array<number | null>>} labelled the ranks of a player's trophies of this source and label
 *
 * @typedef {object} SettleableDailyStore days of the track of the day not settled yet
 * @property {(before: string) => Promise<any[]>} unsettled the days (`{ id, date }`) before this date with runs, not settled yet
 * @property {(day: any) => Promise<boolean>} settle marks the day settled; false if it already was (another server got there first)
 * @property {(day: any, limit: number) => Promise<Array<{ userId: string, name: string }>>} top
 */

/** @param {number[]} tiers */
export const trophyPoints = (tiers) => tiers.reduce((sum, n, i) => sum + n * TROPHY_POINTS[i], 0)

/**
 * The tier won for a place. `kind`: a multiplayer session, a cup, or the final ranking of
 * a track of the day; `rank` from 1, among `field` ranked.
 * @param {'session' | 'cup' | 'daily'} kind @param {number} rank @param {number} field
 * @returns {1 | 2 | 3 | 4 | 5}
 */
export function placeTier(kind, rank, field) {
  const half = Math.ceil(field / 2)
  if (kind === 'cup') return rank === 1 ? 4 : rank <= half ? 3 : 2
  if (kind === 'daily') {
    // (A small field: one tier less for the podium.)
    if (rank === 1) return field >= 5 ? 5 : 4
    if (rank <= 3) return field >= 5 ? 4 : 3
    if (rank <= Math.max(5, Math.ceil(field * 0.1))) return 3
    return rank <= half ? 2 : 1
  }
  return rank === 1 ? 3 : rank <= half ? 2 : 1
}

/** @param {TrophyStore} store @param {{ now?: () => number, dailyDate?: (now: number) => string }} [options] */
export function createDriveTrophies(store, { now = () => Date.now(), dailyDate } = {}) {
  return {
    /** @param {TrophyAward[]} awards */
    async award(awards) {
      if (awards.length === 0) return
      const at = now()
      await store.add(awards.map((a) => ({ ...a, at })))
    },

    /**
     * A run of the track of the day reached this medal: a trophy for it and for each one
     * below it, those not won yet that day. Returns the trophies won (best first).
     * @param {{ userId: string, name: string, date: string, medal: unknown }} run
     * @returns {Promise<Array<{ medal: string, tier: 1 | 2 }>>}
     */
    async awardMedal({ userId, name, date, medal }) {
      if (typeof medal !== 'string' || !MEDAL_IDS.includes(medal)) return []
      const have = new Set(await store.labelled(userId, 'medal', date))
      const won = MEDAL_IDS.slice(0, MEDAL_IDS.indexOf(medal) + 1).filter((m) => !have.has(medalRank(m)))
      if (won.length === 0) return []
      await this.award(won.map((m) => ({ userId, name, tier: MEDAL_TIERS[m], source: 'medal', label: date, rank: medalRank(m) })))
      return won.reverse().map((m) => ({ medal: m, tier: MEDAL_TIERS[m] }))
    },

    /** @param {string} userId */
    async summary(userId) {
      const tiers = await store.tiers(userId)
      return { tiers, points: trophyPoints(tiers), recent: await store.recent(userId, RECENT) }
    },

    /** The players with the most points (and my place, if I have trophies). @param {string | null} userId */
    async leaderboard(userId = null) {
      const all = (await store.totals())
        .map((t) => ({ ...t, points: trophyPoints(t.tiers) }))
        .sort((a, b) => b.points - a.points || b.tiers[4] - a.tiers[4] || b.tiers[3] - a.tiers[3] || a.name.localeCompare(b.name))
        .map((t, i) => ({ rank: i + 1, ...t }))
      return { top: all.slice(0, LEADERBOARD_SIZE), me: all.find((t) => t.userId === userId) ?? null, players: all.length }
    },

    /**
     * The days of the track of the day that are over: their final ranking gives its
     * trophies, once. Call it now and then (each request for the day, a timer).
     * @param {SettleableDailyStore} daily
     */
    async settleDaily(daily) {
      if (!dailyDate) throw new Error('settleDaily needs options.dailyDate')
      const days = await daily.unsettled(dailyDate(now()))
      for (const day of days) {
        if (!(await daily.settle(day))) continue
        const rows = await daily.top(day, 100_000)
        if (rows.length < 2) continue // alone on the track: no ranking to speak of
        await this.award(rows.map((r, i) => ({ userId: r.userId, name: r.name, tier: placeTier('daily', i + 1, rows.length), source: 'daily', label: day.date, rank: i + 1 })))
      }
    },
  }
}

/**
 * A TrophyStore kept in memory (dev server, tests).
 * @returns {TrophyStore}
 */
export function memoryTrophyStore() {
  /** @type {Array<TrophyAward & { at: number }>} */
  const all = []
  const tiersOf = (/** @type {string} */ userId) => {
    const tiers = [0, 0, 0, 0, 0]
    for (const a of all) if (a.userId === userId) tiers[a.tier - 1]++
    return tiers
  }
  return {
    async add(awards) {
      all.push(...awards)
    },
    async tiers(userId) {
      return tiersOf(userId)
    },
    async recent(userId, limit) {
      return all
        .filter((a) => a.userId === userId)
        .slice(-limit)
        .reverse()
        .map((a) => ({ tier: a.tier, source: a.source, label: a.label, rank: a.rank ?? null, at: a.at }))
    },
    async labelled(userId, source, label) {
      return all.filter((a) => a.userId === userId && a.source === source && a.label === label).map((a) => a.rank ?? null)
    },
    async totals() {
      /** @type {Map<string, string>} */
      const names = new Map()
      for (const a of all) names.set(a.userId, a.name)
      return [...names].map(([userId, name]) => ({ userId, name, tiers: tiersOf(userId) }))
    },
  }
}
