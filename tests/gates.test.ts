import test from 'node:test'
import assert from 'node:assert/strict'
import { runPipeline, formatSlipLine, poissonGG, expectedGoals, auditCsv, type GateFixture, type TeamSplit } from '../src/engine/gates'

const good = (over: Partial<TeamSplit> = {}): TeamSplit => ({
  games: 8, scoredPct: 0.875, scoredPerGame: 1.6, concededPerGame: 1.3, cleanSheetsLast6: 1, ...over,
})
const fx = (over: Partial<GateFixture> = {}): GateFixture => ({
  home: 'Alpha FC', away: 'Beta United', league: 'Spain - LaLiga', kickoff: '5:30PM', odds: 1.85,
  homeSplit: good(), awaySplit: good({ scoredPct: 0.75 }), ...over,
})

test('poissonGG matches the formula', () => {
  const p = poissonGG(1.5, 1.2)
  assert.ok(Math.abs(p - (1 - Math.exp(-1.5)) * (1 - Math.exp(-1.2))) < 1e-12)
})

test('expectedGoals blends attack and opposing defence', () => {
  const { lambdaHome, lambdaAway } = expectedGoals(good({ scoredPerGame: 2, concededPerGame: 1 }), good({ scoredPerGame: 1, concededPerGame: 1.4 }))
  assert.equal(lambdaHome, 1.7)
  assert.equal(lambdaAway, 1)
})

test('Gate 1 odds window is inclusive at both ends', () => {
  const r = runPipeline([fx({ odds: 1.7, home: 'A' }), fx({ odds: 2.1, home: 'B', league: 'L2' }), fx({ odds: 1.69, home: 'C', league: 'L3' }), fx({ odds: 2.11, home: 'D', league: 'L4' })])
  assert.deepEqual(r.selected.map((s) => s.fixture.home).sort(), ['A', 'B'])
})

test('Gate 1 excludes friendlies, simulated, two-legged and heavy mismatches', () => {
  const r = runPipeline([
    fx({ league: 'International Friendlies' }), fx({ league: 'Simulated Reality League - SRL' }),
    fx({ league: 'Cup 1st Leg' }), fx({ favouriteOdds: 1.2 }),
  ])
  assert.equal(r.selected.length, 0)
  assert.equal(r.rejected.filter((x) => x.gate === 1).length, 4)
})

test('missing stats are never guessed', () => {
  const r = runPipeline([fx({ homeSplit: undefined })])
  assert.equal(r.selected.length, 0)
  assert.equal(r.rejected[0].gate, 'data')
})

test('Gate 2 rejects weak scorers and clean-sheet heavy teams', () => {
  const r = runPipeline([
    fx({ home: 'W1', homeSplit: good({ scoredPct: 0.5 }) }),
    fx({ home: 'W2', awaySplit: good({ scoredPct: 0.5 }) }),
    fx({ home: 'W3', homeSplit: good({ cleanSheetsLast6: 3 }) }),
    fx({ home: 'W4', awaySplit: good({ concededPerGame: 0.6 }) }),
  ])
  assert.equal(r.selected.length, 0)
})

test('Gate 3 rejects lopsided pairings', () => {
  const r = runPipeline([fx({ homeSplit: good({ scoredPerGame: 3.2, concededPerGame: 1.2 }), awaySplit: good({ scoredPerGame: 1.1, concededPerGame: 1.5 }) })])
  assert.equal(r.selected.length, 0)
  assert.equal(r.rejected[0].gate, 3)
})

test('ranking is by edge, then P(GG)', () => {
  const strong = fx({ home: 'Strong', league: 'LA', odds: 2.0, homeSplit: good({ scoredPerGame: 2.0, concededPerGame: 1.8 }), awaySplit: good({ scoredPerGame: 1.9, concededPerGame: 1.7, scoredPct: 0.8 }) })
  const mild = fx({ home: 'Mild', league: 'LB', odds: 1.75 })
  const r = runPipeline([mild, strong])
  assert.equal(r.selected[0].fixture.home, 'Strong')
  assert.ok(r.selected[0].edge >= r.selected[1].edge)
})

test('Gate 5 caps 6 per league, tiers split 15/20/15, shortfall is reported', () => {
  const many: GateFixture[] = []
  for (let i = 0; i < 80; i += 1) many.push(fx({ home: `H${i}`, away: `A${i}`, league: `League ${i % 12}`, kickoff: `${1 + (i % 8)}:00PM`, odds: 1.75 + (i % 30) / 100 }))
  const r = runPipeline(many, { maxPerKickoffHour: 100 })
  assert.equal(r.selected.length, 50)
  const byLeague = new Map<string, number>()
  r.selected.forEach((s) => byLeague.set(s.fixture.league, (byLeague.get(s.fixture.league) ?? 0) + 1))
  assert.ok([...byLeague.values()].every((n) => n <= 6))
  assert.equal(r.selected.filter((s) => s.tier === 1).length, 15)
  assert.equal(r.selected.filter((s) => s.tier === 2).length, 20)
  assert.equal(r.selected.filter((s) => s.tier === 3).length, 15)
  const few = runPipeline(many.slice(0, 10))
  assert.equal(few.shortfall, 50 - few.selected.length)
})

test('output line keeps SportyBet strings verbatim', () => {
  const r = runPipeline([fx({ home: 'Kanchanaburi Power FC', away: "Hapoel Be'er Sheva", league: 'Thailand - Thai League 2', kickoff: '12:00PM' })])
  assert.equal(formatSlipLine(r.selected[0]), "1. Kanchanaburi Power FC vs Hapoel Be'er Sheva | 1.85 | 12:00PM | Thailand - Thai League 2 | Tier 1")
  assert.match(auditCsv(r), /^rank,tier,sportyId/)
})
