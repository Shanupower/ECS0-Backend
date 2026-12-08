import assert from 'node:assert/strict'
import {
  BRANCH_CC_EXPORT_HEADERS,
  buildBranchCcReportData,
  buildBranchCcExportRows
} from '../../services/reports/branch-cc-report.js'

const allBranches = [
  { branch_code: 'BR_Z', branch_name: 'Warangal' },
  { branch_code: 'BR_A', branch_name: 'Ameerpet' },
  { branch_code: 'BR_M', branch_name: 'Madhapur' },
  { branch_code: 'BR_D', branch_name: 'Dilsukhnagar' }
]

const rawRows = [
  { branch_code: 'BR_A', branch_name: 'Ameerpet', receipt_count: 3, cc_collection: 295000.5 },
  { branch_code: 'br_z', branch_name: 'WARANGAL', receipt_count: 1, cc_collection: 4600 }
]

const data = buildBranchCcReportData(allBranches, rawRows)

// 1. All active branches are present and sorted A-Z
assert.deepEqual(
  data.rows.map((r) => r.branch_name),
  ['Ameerpet', 'Dilsukhnagar', 'Madhapur', 'Warangal']
)

// 2. Zero-activity branches are included with 0 receipt_count and 0 cc_collection
const dilsukhnagar = data.rows.find((r) => r.branch_name === 'Dilsukhnagar')
assert.equal(dilsukhnagar.receipt_count, 0)
assert.equal(dilsukhnagar.cc_collection, 0)

const madhapur = data.rows.find((r) => r.branch_name === 'Madhapur')
assert.equal(madhapur.receipt_count, 0)
assert.equal(madhapur.cc_collection, 0)

// 3. Active branches merged case-insensitively without duplicates
assert.equal(data.rows.length, 4)
assert.equal(data.rows.find((r) => r.branch_name === 'Ameerpet').cc_collection, 295000.5)
assert.equal(data.rows.find((r) => r.branch_name === 'Warangal').receipt_count, 1)

// 4. Grand totals include all branches (including zeros)
assert.deepEqual(data.totals, {
  total_branches: 4,
  total_receipts: 4,
  total_cc: 299600.5
})

// 5. Export headers & rows include Grand Total as the last row
assert.deepEqual(BRANCH_CC_EXPORT_HEADERS, ['Branch', 'Receipt Count', 'CC Collection'])
const exportRows = buildBranchCcExportRows(data)
assert.equal(exportRows.length, 5)
assert.deepEqual(exportRows[0], ['Ameerpet', 3, 295000.5])
assert.deepEqual(exportRows[1], ['Dilsukhnagar', 0, 0])
assert.deepEqual(exportRows[4], ['Grand Total', 4, 299600.5])

// 6. Verify routes/reports.js imports cleanly
await import('../../routes/reports.js')

console.log('[Backend] branch CC report tests passed')

