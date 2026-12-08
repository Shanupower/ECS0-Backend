import assert from 'node:assert/strict'

import { computeBondMaturityDate } from '../../services/reports/report-date-helpers.js'
import { MATURITY_DATE_AQL } from '../../services/reports/operational-reports.js'

// Normal calendar month addition
assert.equal(computeBondMaturityDate('2026-12-08', 36), '2029-12-08')
assert.equal(computeBondMaturityDate('2026-06-15', 12), '2027-06-15')
assert.equal(computeBondMaturityDate('2026-06-15T10:30:00.000Z', 6), '2026-12-15')

// Month-end clamping (non-leap and leap year)
assert.equal(computeBondMaturityDate('2026-01-31', 1), '2026-02-28')
assert.equal(computeBondMaturityDate('2028-01-31', 1), '2028-02-29')
assert.equal(computeBondMaturityDate('2026-03-31', 1), '2026-04-30')

// Invalid / zero inputs return null
assert.equal(computeBondMaturityDate('', 36), null)
assert.equal(computeBondMaturityDate('2026-12-08', 0), null)
assert.equal(computeBondMaturityDate('2026-12-08', -12), null)
assert.equal(computeBondMaturityDate('2026-12-08', null), null)
assert.equal(computeBondMaturityDate('not-a-date', 12), null)

// MATURITY_DATE_AQL includes dynamic bond tenure fallback and balanced parens
assert.match(MATURITY_DATE_AQL, /DATE_ADD/)
assert.match(MATURITY_DATE_AQL, /tenure_months/)
let depth = 0
for (const ch of MATURITY_DATE_AQL) {
  if (ch === '(') depth++
  if (ch === ')') depth--
  assert.ok(depth >= 0, 'MATURITY_DATE_AQL unmatched ")"')
}
assert.equal(depth, 0, 'MATURITY_DATE_AQL unclosed "("')

console.log('[White Box] bond maturity date tests passed')
