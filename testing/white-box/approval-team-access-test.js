import assert from 'node:assert/strict'
import { collectReceiptTeamIds } from '../../services/approval-team-access.js'

// Collects current_team_id, approved_by_team_ids, and stage_history team_ids without duplicates
const receipt = {
  current_team_id: 'team_2',
  approved_by_team_ids: ['team_1', 'team_2'],
  stage_history: [
    { team_id: 'team_1' },
    { team_id: 'team_3' },
    { team_id: null },
    {}
  ]
}

assert.deepEqual(
  collectReceiptTeamIds(receipt).sort(),
  ['team_1', 'team_2', 'team_3']
)

// currentOnly returns only current_team_id
assert.deepEqual(
  collectReceiptTeamIds(receipt, { currentOnly: true }),
  ['team_2']
)

// Handles empty/null receipts gracefully
assert.deepEqual(collectReceiptTeamIds(null), [])
assert.deepEqual(collectReceiptTeamIds({}), [])
assert.deepEqual(collectReceiptTeamIds({ current_team_id: '' }, { currentOnly: true }), [])

// Verify all modified routes/services import cleanly
await import('../../routes/approvals.js')
await import('../../routes/tasks.js')
await import('../../routes/teams.js')
await import('../../routes/receipt-media.js')
await import('../../routes/receipt-pdf.js')
await import('../../services/receipt-stage-engine.js')

console.log('[Backend] approval team access tests passed')

