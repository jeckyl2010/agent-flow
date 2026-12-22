import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import type { Star } from '../web/lib/session-sky'
import { collide, layoutSky, ORBIT, orbitOf, sectorsOf } from '../web/lib/sky-layout'

const star = (id: string, project: string, status: Star['status'], since = 0) => ({ id, project, status, since }) as Star

test('the more a session wants from you, the nearer the middle', () => {
  const orbits = (['needs', 'done', 'working', 'idle'] as const).map(status => orbitOf({ status, since: 0 }, 0))
  assert.deepEqual(orbits, orbits.toSorted((a, b) => a - b))
  assert.ok(orbitOf({ status: 'done', since: 0 }, 10 * 60_000) > orbitOf({ status: 'done', since: 0 }, 0))
})

test('a project keeps its direction whatever order the sessions come in', () => {
  assert.deepEqual(sectorsOf(['a', 'b', 'c']), sectorsOf(['c', 'a', 'b', 'a']))
})

test('projects are spread around the sky', () => {
  const angles = sectorsOf(Array.from({ length: 6 }, (_, i) => `project-${i}`)).map(s => s.angle)
  const gaps = angles.map((a, i) => (angles[(i + 1) % 6] - a + (i === 5 ? Math.PI * 2 : 0)))
  assert.ok(Math.min(...gaps) > 0.7, `smallest gap ${Math.min(...gaps)}`)
})

test('stars stand on true circles, clear of each other and their words', () => {
  const statuses = ['needs', 'working', 'done', 'idle'] as const
  const stars = Array.from({ length: 9 }, (_, i) => star(`s${i}`, `p${i % 3}`, statuses[i % 4]))
  const { at, center, radius } = layoutSky(stars, 1200, 800, 0)
  for (const [i, s] of stars.entries()) {
    const [x, y] = at.get(s.id)!
    assert.ok(Math.abs(Math.hypot(x - center[0], y - center[1]) - ORBIT[s.status] * radius) < 1e-6)
    for (const other of stars.slice(i + 1)) assert.ok(!collide([x, y], at.get(other.id)!, center[0]), `${s.id} and ${other.id}`)
  }
})
