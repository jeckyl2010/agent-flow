import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import type { Agent, AgentSpend } from '../web/lib/agent-types'
import { llmImpacts, findModel, sessionImpacts, formatImpact, midpoint, type EcoImpacts } from '../web/lib/eco-impact'

// Reference values from EcoLogits itself (Python, llm_impacts with request_latency=inf), at the
// commit web/lib/data/ecologits.json was taken from: [min, max] of energy, gwp, adpe, pe, wcf
type Ref = Array<[number, number]>

function assertMatches(actual: EcoImpacts | undefined, expected: Ref) {
  assert.ok(actual)
  const kinds = ['energy', 'gwp', 'adpe', 'pe', 'wcf'] as const
  kinds.forEach((k, i) => {
    for (const [end, j] of [['min', 0], ['max', 1]] as const) {
      const got = actual[k][end]
      const want = expected[i][j]
      assert.ok(Math.abs(got - want) <= Math.abs(want) * 1e-9, `${k}.${end}: ${got} != ${want}`)
    }
  })
}

test('matches EcoLogits for Opus 5.5 at the world mix (its calculator: 4.40 kWh, 2.05 kgCO2eq, 19.9 L)', () => {
  const impacts = llmImpacts('claude-opus-5-5', 1_000_000, 1, 'WOR')
  assertMatches(impacts, [
    [2.9773398881555737, 5.814303530439841],
    [1.404255189979586, 2.704407257602043],
    [2.2677737656742913e-06, 2.306044405208706e-06],
    [8.205946268455644, 15.545454907409274],
    [11.990539865903015, 27.817464185475917],
  ])
  assert.equal(midpoint(impacts!.energy).toFixed(2), '4.40')
  assert.equal(midpoint(impacts!.gwp).toFixed(2), '2.05')
  assert.equal(midpoint(impacts!.wcf).toFixed(1), '19.9')
})

test('matches EcoLogits for a dense model through its alias, in the USA', () => {
  assertMatches(llmImpacts('claude-haiku-4-5', 800), [
    [4.689854707183771e-05, 0.00012406498639163928],
    [1.9539664920340346e-05, 5.071430762079799e-05],
    [8.930461296168314e-11, 1.8159212670440314e-10],
    [0.00047350374421661917, 0.0012402549356884114],
    [0.00015248434398034406, 0.0004973040503730847],
  ])
})

test('requests figured together equal the sum of each', () => {
  // EcoLogits for 120, 900 and 3000 output tokens, summed
  assertMatches(llmImpacts('claude-fable-5-1', 4020, 3), [
    [0.03611000661833763, 0.08219072652792057],
    [0.01464824480680085, 0.03236167354004454],
    [4.6551250083434444e-08, 5.109250503052385e-08],
    [0.3595612465627864, 0.8060096933347898],
    [0.11740684976634473, 0.32945460596283044],
  ])
})

test('matches EcoLogits for the models 0.12.0 added: Fable 5.2 and Haiku 5.5, in the USA', () => {
  assertMatches(llmImpacts('claude-fable-5-2', 2000), [
    [0.01497662609376764, 0.033344939763422336],
    [0.005941766650081858, 0.013002546424697125],
    [1.182428459996219e-08, 1.363448191210666e-08],
    [0.14743748128355066, 0.32539705144063324],
    [0.04869449370039034, 0.13366038304675099],
  ])
  assertMatches(llmImpacts('claude-haiku-5-5', 2000), [
    [0.0001108745538168404, 0.00029683426817443876],
    [4.4938411854128935e-05, 0.00011873955942012523],
    [1.4077598393500548e-10, 2.8895161044130267e-10],
    [0.001103533088405624, 0.0029345212461943273],
    [0.00036049376064843154, 0.0011898351674072861],
  ])
})

test('model IDs find the most specific entry', () => {
  assert.equal(findModel('claude-opus-5-5')?.name, 'claude-opus-5-5')
  assert.equal(findModel('claude-opus-5-5[1m]')?.name, 'claude-opus-5-5')
  assert.equal(findModel('claude-opus-5')?.name, 'claude-opus-5')
  assert.equal(findModel('claude-opus-5-20260401')?.name, 'claude-opus-5') // a date, not a version
  // Not listed yet: the newest version before it, not 5.0
  assert.equal(findModel('claude-opus-5-9')?.name, 'claude-opus-5-5')
  assert.equal(findModel('claude-sonnet-5-9[1m]')?.name, 'claude-sonnet-5-5')
  assert.equal(findModel('claude-fable-5-2')?.name, 'claude-fable-5-2')
  assert.equal(findModel('claude-haiku-5-5')?.name, 'claude-haiku-5-5')
  assert.equal(findModel('claude-opus-5.5')?.name, 'claude-opus-5-5') // a gateway's dotted spelling
  assert.equal(findModel('claude-opus-4.8')?.name, 'claude-opus-4-8')
  assert.equal(findModel('claude-sonnet-4-5-20250929')?.name, 'claude-sonnet-4-5-20250929')
  assert.equal(findModel('claude-haiku-4-5')?.name, 'claude-haiku-4-5-20251001')
  assert.equal(findModel('gpt-5.3-codex'), undefined)
  assert.equal(findModel(undefined), undefined)
})

function spend(output: number, steps: number, isComplete = true): AgentSpend {
  return { cost: 0, input: 0, output, cacheRead: 0, cacheWrite: 0, steps, isComplete }
}

function agent(id: string, fields: Partial<Agent>): Agent {
  return { id, name: id, isMain: false, tokensUsed: 0, ...fields } as Agent
}

test('the session sums its measured agents and says what it left out', () => {
  const agents = new Map([
    ['main', agent('main', { isMain: true, model: 'claude-opus-5-5', spend: spend(2000, 4) })],
    ['sub', agent('sub', { model: 'claude-opus-5-5', spend: spend(500, 1) })],
    ['codex', agent('codex', { model: 'gpt-5.3-codex', spend: spend(300, 1) })],
  ])
  const s = sessionImpacts(agents)
  const whole = llmImpacts('claude-opus-5-5', 2500, 5)!
  assert.ok(Math.abs(s.total.energy.max - whole.energy.max) < 1e-15)
  assert.equal(s.outputTokens, 2500)
  assert.equal(s.uncountedAgents, 1)
  assert.equal(s.isPartial, false)

  agents.set('late', agent('late', { tokensUsed: 1200 }))
  assert.equal(sessionImpacts(agents).isPartial, true)
})

test('an agent that switched models is figured per model, not all at its latest', () => {
  const switched = agent('main', {
    isMain: true, model: 'claude-opus-5-5', modelTag: { model: 'claude-opus-5-5', changedAt: 0 },
    spend: {
      ...spend(1000, 4),
      byModel: [{ model: 'claude-haiku-4-5', output: 800, requests: 3 }, { model: 'claude-opus-5-5', output: 200, requests: 1 }],
    },
  })
  const s = sessionImpacts(new Map([['main', switched]]))
  const haiku = llmImpacts('claude-haiku-4-5', 800, 3)!
  const opus = llmImpacts('claude-opus-5-5', 200, 1)!
  assert.ok(Math.abs(s.total.energy.max - (haiku.energy.max + opus.energy.max)) < 1e-15)
  assert.equal(s.outputTokens, 1000)
  // All of it at Opus would be more than twice the energy
  assert.ok(llmImpacts('claude-opus-5-5', 1000, 4)!.energy.max > 2 * s.total.energy.max)
})

test('a breakdown with only models EcoLogits lacks leaves the agent uncounted', () => {
  const codex = agent('codex', { model: 'gpt-5.3-codex', spend: { ...spend(300, 1), byModel: [{ model: 'gpt-5.3-codex', output: 300, requests: 1 }] } })
  const s = sessionImpacts(new Map([['codex', codex]]))
  assert.equal(s.uncountedAgents, 1)
  assert.equal(s.outputTokens, 0)
})

test('values read in the unit that fits', () => {
  assert.deepEqual(formatImpact('energy', 4.526), { value: '4.53', unit: 'kWh' })
  assert.deepEqual(formatImpact('energy', 0.1), { value: '100', unit: 'Wh' })
  assert.deepEqual(formatImpact('gwp', 0.0021), { value: '2.1', unit: 'gCO₂eq' })
  assert.deepEqual(formatImpact('wcf', 0.25), { value: '250', unit: 'mL' })
  assert.deepEqual(formatImpact('adpe', 3.93e-6), { value: '3.93', unit: 'mgSbeq' })
  assert.deepEqual(formatImpact('pe', 0), { value: '0', unit: 'J' })
})
