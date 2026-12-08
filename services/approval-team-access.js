import { q } from '../config/database.js'

/**
 * Return the `_key` list of active approval teams that `userId` belongs to
 * (either in `member_ids` or as `lead_user_id`).
 */
export async function getUserApprovalTeamIds(userId) {
  const uid = userId != null ? String(userId).trim() : ''
  if (!uid) return []
  try {
    const rows = await q(`
      FOR t IN teams
        FILTER t.is_active != false
        FILTER @uid IN (t.member_ids || []) OR TO_STRING(t.lead_user_id) == @uid
        RETURN TO_STRING(t._key)
    `, { uid })
    return [...new Set(rows.filter(Boolean))]
  } catch (err) {
    console.warn('[approval-team-access] getUserApprovalTeamIds warn:', err.message)
    return []
  }
}

/**
 * Collect all approval team IDs associated with a receipt (currently holding it,
 * previously approved in this cycle, or present in stage_history).
 */
export function collectReceiptTeamIds(receipt, { currentOnly = false } = {}) {
  if (!receipt || typeof receipt !== 'object') return []
  const ids = new Set()
  if (receipt.current_team_id != null && String(receipt.current_team_id).trim() !== '') {
    ids.add(String(receipt.current_team_id).trim())
  }
  if (!currentOnly) {
    if (Array.isArray(receipt.approved_by_team_ids)) {
      for (const tid of receipt.approved_by_team_ids) {
        if (tid != null && String(tid).trim() !== '') ids.add(String(tid).trim())
      }
    }
    if (Array.isArray(receipt.stage_history)) {
      for (const entry of receipt.stage_history) {
        if (entry?.team_id != null && String(entry.team_id).trim() !== '') {
          ids.add(String(entry.team_id).trim())
        }
      }
    }
  }
  return [...ids]
}

/**
 * Check whether `user` is an active member (or lead) of a team associated with `receipt`.
 * Pass `{ currentOnly: true }` to restrict to `receipt.current_team_id`.
 */
export async function isUserOnReceiptApprovalTeam(receipt, user, { currentOnly = false } = {}) {
  if (!receipt || !user) return false
  const uid = String(user.sub ?? user._key ?? '').trim()
  if (!uid) return false
  const teamIds = collectReceiptTeamIds(receipt, { currentOnly })
  if (!teamIds.length) return false
  try {
    const rows = await q(`
      FOR t IN teams
        FILTER t._key IN @teamIds
        FILTER t.is_active != false
        FILTER @uid IN (t.member_ids || []) OR TO_STRING(t.lead_user_id) == @uid
        LIMIT 1
        RETURN true
    `, { teamIds, uid })
    return rows.length > 0
  } catch (err) {
    console.warn('[approval-team-access] isUserOnReceiptApprovalTeam warn:', err.message)
    return false
  }
}

