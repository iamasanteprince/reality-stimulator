import { calculateProbabilities } from './simulation'

/**
 * 5-Gate GG (Both Teams To Score: Yes) filtration pipeline.
 * Pure functions only: callers supply real team splits (e.g. from API-Football).
 * SportyBet strings (home, away, league, kickoff, sportyId) are never altered.
 */

export type TeamSplit = {
  /** Number of league games in the sample (home games for the home team, away games for the away team). */
  games: number
  /** Share of those games in which the team scored, 0..1. */
  scoredPct: number
  scoredPerGame: number
  concededPerGame: number
  /** Clean sheets in the team's last 6 league matches. */
  cleanSheetsLast6: number
}

export type GateFixture = {
  /** Exact SportyBet strings. */
  sportyId?: string
  home: string
  away: string
  league: string
  kickoff: string
  /** GG (Yes) decimal odds. */
  odds: number
  /** Optional: 1X2 price of the favourite, used for the mismatch exclusion. */
  favouriteOdds?: number
  /** Optional: league average total goals per game. */
  leagueAvgGoals?: number
  homeSplit?: TeamSplit
  awaySplit?: TeamSplit
}

export type GateConfig = {
  minOdds: number
  maxOdds: number
  minFavouriteOdds: number
  minLeagueAvgGoals: number
  minSampleGames: number
  homeScoredPct: number
  homeLambda: number
  awayScoredPct: number
  awayLambda: number
  minConceded: number
  maxCleanSheetsLast6: number
  minSymmetry: number
  maxPerLeague: number
  /** Soft spread rule: max picks from one kickoff hour. Use Infinity to disable. */
  maxPerKickoffHour: number
  total: number
  tier1: number
  tier2: number
}

export const DEFAULT_GATE_CONFIG: GateConfig = {
  minOdds: 1.7,
  maxOdds: 2.1,
  minFavouriteOdds: 1.35,
  minLeagueAvgGoals: 2.0,
  minSampleGames: 5,
  homeScoredPct: 0.75,
  homeLambda: 1.3,
  awayScoredPct: 0.65,
  awayLambda: 1.1,
  minConceded: 1.0,
  maxCleanSheetsLast6: 2,
  minSymmetry: 0.65,
  maxPerLeague: 6,
  maxPerKickoffHour: 12,
  total: 50,
  tier1: 15,
  tier2: 35,
}

export type Tier = 1 | 2 | 3

export type Rejection = { fixture: GateFixture; gate: 1 | 2 | 3 | 5 | 'data'; reason: string }

export type Scored = {
  fixture: GateFixture
  lambdaHome: number
  lambdaAway: number
  /** Independent Poisson: (1 - e^-lH)(1 - e^-lA). Used for ranking, per the spec. */
  pGG: number
  /** Dixon-Coles cross-check from the app's engine (rho -0.05). Informational. */
  pGGDixonColes: number
  symmetry: number
  edge: number
}

export type Selected = Scored & { rank: number; tier: Tier }

export type PipelineResult = {
  selected: Selected[]
  rejected: Rejection[]
  /** Fixtures that passed Gates 1-4 but were dropped by the Gate 5 caps. */
  droppedByCaps: Scored[]
  requested: number
  shortfall: number
}

const EXCLUDED_LEAGUE = /\b(friendl|simulated|srl|virtual|esoccer|e-soccer)/i
const EXCLUDED_ROUND = /\b(1st leg|2nd leg|first leg|second leg|two-?legged)\b/i

export function poissonGG(lambdaHome: number, lambdaAway: number) {
  return (1 - Math.exp(-lambdaHome)) * (1 - Math.exp(-lambdaAway))
}

/** Home attack blended with away defence (and the reverse). */
export function expectedGoals(home: TeamSplit, away: TeamSplit) {
  return {
    lambdaHome: (home.scoredPerGame + away.concededPerGame) / 2,
    lambdaAway: (away.scoredPerGame + home.concededPerGame) / 2,
  }
}

function gate1(f: GateFixture, c: GateConfig): string | null {
  if (!Number.isFinite(f.odds)) return 'odds missing'
  if (f.odds < c.minOdds || f.odds > c.maxOdds) return `odds ${f.odds.toFixed(2)} outside ${c.minOdds}-${c.maxOdds}`
  if (EXCLUDED_LEAGUE.test(f.league)) return 'friendly or simulated competition'
  if (EXCLUDED_ROUND.test(f.league)) return 'two-legged tie'
  if (f.favouriteOdds !== undefined && f.favouriteOdds < c.minFavouriteOdds) {
    return `heavy mismatch (favourite ${f.favouriteOdds.toFixed(2)})`
  }
  return null
}

function gate2(h: TeamSplit, a: TeamSplit, lH: number, lA: number, c: GateConfig): string | null {
  if (h.games < c.minSampleGames || a.games < c.minSampleGames) return 'sample too small'
  if (h.scoredPct < c.homeScoredPct) return `home scored in ${(h.scoredPct * 100).toFixed(0)}% of home games`
  if (a.scoredPct < c.awayScoredPct) return `away scored in ${(a.scoredPct * 100).toFixed(0)}% of away games`
  if (lH < c.homeLambda) return `lambda home ${lH.toFixed(2)} below ${c.homeLambda}`
  if (lA < c.awayLambda) return `lambda away ${lA.toFixed(2)} below ${c.awayLambda}`
  if (h.concededPerGame < c.minConceded || a.concededPerGame < c.minConceded) return 'a team concedes under 1.0 per game'
  if (h.cleanSheetsLast6 > c.maxCleanSheetsLast6 || a.cleanSheetsLast6 > c.maxCleanSheetsLast6) {
    return 'more than 2 clean sheets in last 6'
  }
  return null
}

function kickoffHour(kickoff: string) {
  const m = /(\d{1,2})[:.]\d{2}\s*([AP]M)?/i.exec(kickoff)
  if (!m) return kickoff
  let hour = Number(m[1])
  const meridiem = m[2]?.toUpperCase()
  if (meridiem === 'PM' && hour < 12) hour += 12
  if (meridiem === 'AM' && hour === 12) hour = 0
  return String(hour)
}

export function tierForRank(rank: number, c: GateConfig = DEFAULT_GATE_CONFIG): Tier {
  if (rank <= c.tier1) return 1
  if (rank <= c.tier2) return 2
  return 3
}

export function runPipeline(fixtures: GateFixture[], overrides: Partial<GateConfig> = {}): PipelineResult {
  const c: GateConfig = { ...DEFAULT_GATE_CONFIG, ...overrides }
  const rejected: Rejection[] = []
  const survivors: Scored[] = []

  for (const f of fixtures) {
    const g1 = gate1(f, c)
    if (g1) {
      rejected.push({ fixture: f, gate: 1, reason: g1 })
      continue
    }
    if (!f.homeSplit || !f.awaySplit) {
      rejected.push({ fixture: f, gate: 'data', reason: 'no verified team stats; not ranked' })
      continue
    }
    const { lambdaHome, lambdaAway } = expectedGoals(f.homeSplit, f.awaySplit)

    const g2 = gate2(f.homeSplit, f.awaySplit, lambdaHome, lambdaAway, c)
    if (g2) {
      rejected.push({ fixture: f, gate: 2, reason: g2 })
      continue
    }
    if (f.leagueAvgGoals !== undefined && f.leagueAvgGoals < c.minLeagueAvgGoals) {
      // Both teams must clearly beat the league trend: stricter scoring rates than Gate 2 requires.
      const breaksTrend = f.homeSplit.scoredPct >= c.homeScoredPct + 0.1 && f.awaySplit.scoredPct >= c.awayScoredPct + 0.1
      if (!breaksTrend) {
        rejected.push({ fixture: f, gate: 1, reason: `low-scoring league (${f.leagueAvgGoals.toFixed(2)} goals/game)` })
        continue
      }
    }

    const symmetry = Math.min(lambdaHome, lambdaAway) / Math.max(lambdaHome, lambdaAway)
    if (symmetry < c.minSymmetry) {
      rejected.push({ fixture: f, gate: 3, reason: `lopsided (symmetry ${symmetry.toFixed(2)})` })
      continue
    }

    const pGG = poissonGG(lambdaHome, lambdaAway)
    const pGGDixonColes = calculateProbabilities(Math.min(lambdaHome, 10), Math.min(lambdaAway, 10)).bttsYes
    survivors.push({ fixture: f, lambdaHome, lambdaAway, pGG, pGGDixonColes, symmetry, edge: pGG - 1 / f.odds })
  }

  // Gate 4: edge first, then P(GG).
  survivors.sort((x, y) => y.edge - x.edge || y.pGG - x.pGG)

  // Gate 5: league cap + kickoff-hour spread, then tiers.
  const selected: Selected[] = []
  const droppedByCaps: Scored[] = []
  const perLeague = new Map<string, number>()
  const perHour = new Map<string, number>()
  for (const s of survivors) {
    if (selected.length >= c.total) {
      droppedByCaps.push(s)
      continue
    }
    const league = s.fixture.league
    const hour = kickoffHour(s.fixture.kickoff)
    if ((perLeague.get(league) ?? 0) >= c.maxPerLeague || (perHour.get(hour) ?? 0) >= c.maxPerKickoffHour) {
      droppedByCaps.push(s)
      continue
    }
    perLeague.set(league, (perLeague.get(league) ?? 0) + 1)
    perHour.set(hour, (perHour.get(hour) ?? 0) + 1)
    const rank = selected.length + 1
    selected.push({ ...s, rank, tier: tierForRank(rank, c) })
  }
  for (const s of droppedByCaps) rejected.push({ fixture: s.fixture, gate: 5, reason: 'league or kickoff cap reached' })

  return { selected, rejected, droppedByCaps, requested: c.total, shortfall: Math.max(0, c.total - selected.length) }
}

/** Exact paste format. SportyBet strings are emitted verbatim. */
export function formatSlipLine(s: Selected) {
  const f = s.fixture
  return `${s.rank}. ${f.home} vs ${f.away} | ${f.odds.toFixed(2)} | ${f.kickoff} | ${f.league} | Tier ${s.tier}`
}

export function formatSlip(result: PipelineResult) {
  return result.selected.map(formatSlipLine).join('\n')
}

/** Audit rows so every number behind a pick can be checked. */
export function auditCsv(result: PipelineResult) {
  const header = 'rank,tier,sportyId,home,away,league,kickoff,odds,lambdaHome,lambdaAway,pGG,pGGDixonColes,symmetry,edge'
  const esc = (v: string | number | undefined) => `"${String(v ?? '').replace(/"/g, '""')}"`
  const rows = result.selected.map((s) =>
    [
      s.rank, s.tier, s.fixture.sportyId, s.fixture.home, s.fixture.away, s.fixture.league, s.fixture.kickoff,
      s.fixture.odds.toFixed(2), s.lambdaHome.toFixed(3), s.lambdaAway.toFixed(3), s.pGG.toFixed(4),
      s.pGGDixonColes.toFixed(4), s.symmetry.toFixed(3), s.edge.toFixed(4),
    ].map(esc).join(','),
  )
  return [header, ...rows].join('\n')
}
