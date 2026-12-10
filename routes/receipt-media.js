import express from 'express'
import fs from 'fs'
import path from 'path'
import { q, getBranchIdentifiersForFilter } from '../config/database.js'
import { requireAuth } from '../middleware/auth.js'
import { uploadMultiple, uploadsDir } from '../middleware/upload.js'
import { isUserOnReceiptApprovalTeam } from '../services/approval-team-access.js'

const router = express.Router()

async function branchesOverlap(receiptBranch, user) {
  if (!receiptBranch) return false
  const userBranch = user.branch_code || user.branch
  if (!userBranch) return false
  const recIds = await getBranchIdentifiersForFilter(receiptBranch)
  const userIds = await getBranchIdentifiersForFilter(userBranch)
  if (recIds.length && userIds.length) {
    return recIds.some(rid => userIds.includes(rid))
  }
  return String(receiptBranch).trim().toLowerCase() === String(userBranch).trim().toLowerCase()
}

/** Admin, creator, same emp_code, or same branch (branch/manager/employee) */
async function canAccessReceiptMedia(req, receipt) {
  if (req.user.role === 'admin') return true
  if (receipt.user_id != null && String(receipt.user_id) === String(req.user.sub)) return true
  if (receipt.emp_code && req.user.emp_code &&
      String(receipt.emp_code).trim().toLowerCase() === String(req.user.emp_code).trim().toLowerCase()) {
    return true
  }
  const role = req.user.role
  if ((role === 'branch' || role === 'manager' || role === 'employee') && receipt.branch) {
    return branchesOverlap(receipt.branch, req.user)
  }
  return false
}

/** Admin, creator, same emp_code, same branch, or member of an approval team on this receipt */
async function canViewReceiptMedia(req, receipt) {
  if (await canAccessReceiptMedia(req, receipt)) return true
  return isUserOnReceiptApprovalTeam(receipt, req.user)
}

/**
 * Approval-evidence uploads are narrower than general receipt media:
 * only admins, the receipt creator, and members of the team currently
 * holding the receipt may attach evidence. All other callers fall back
 * to `canAccessReceiptMedia`.
 */
async function canUploadApprovalEvidence(req, receipt) {
  if (req.user.role === 'admin') return true
  const uid = String(req.user.sub || req.user._key || '')
  // Creator
  if (receipt.user_id != null && String(receipt.user_id) === uid) return true
  if (receipt.emp_code && req.user.emp_code &&
      String(receipt.emp_code).trim().toLowerCase() === String(req.user.emp_code).trim().toLowerCase()) {
    return true
  }
  // Current team member
  return isUserOnReceiptApprovalTeam(receipt, req.user, { currentOnly: true })
}

const receiptMetaReturn = `{
      id: receipt._key,
      user_id: receipt.user_id,
      emp_code: receipt.emp_code,
      branch: receipt.branch,
      status: receipt.status,
      deleted_at: receipt.deleted_at,
      current_team_id: receipt.current_team_id,
      approved_by_team_ids: receipt.approved_by_team_ids,
      stage_history: receipt.stage_history,
      files: receipt.files
    }`

const APPROVAL_STAGES = new Set(['submit', 'route', 'complete', 'reject', 'override'])

// Upload media for receipt
router.post('/:id/media', requireAuth, uploadMultiple, async (req, res) => {
  try {
    const receiptId = req.params.id
    
    // Verify receipt exists and user has access
    const receiptRows = await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      LIMIT 1
      RETURN ${receiptMetaReturn}
    `, { id: receiptId })
    if (!receiptRows.length) {
      return res.status(404).json({ error: 'receipt_not_found' })
    }
    
    const receipt = receiptRows[0]

    if (receipt.deleted_at) {
      return res.status(400).json({ error: 'receipt_deleted', detail: 'Cannot upload documents to a deleted receipt' })
    }

    // `category` is optional. When the caller marks an upload as
    // `approval_evidence`, we apply the stricter creator/current-team/admin
    // gate and stamp the extra audit fields onto each file record.
    const rawCategory = (req.body?.category || '').trim().toLowerCase()
    const isApprovalEvidence = rawCategory === 'approval_evidence'

    if (isApprovalEvidence) {
      if (!(await canUploadApprovalEvidence(req, receipt))) {
        return res.status(403).json({ error: 'forbidden', detail: 'Only the creator, current team members, or admins can attach approval evidence' })
      }
    } else {
      if (receipt.status === 'Completed' && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'forbidden', detail: 'Additional documents cannot be uploaded once a receipt is Completed (admin only)' })
      }
      if (!(await canViewReceiptMedia(req, receipt))) {
        return res.status(403).json({ error: 'forbidden', detail: 'You do not have permission to upload documents to this receipt' })
      }
    }

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'no_files_uploaded' })
    }

    const docLabel = typeof req.body?.doc_label === 'string' ? req.body.doc_label.trim().slice(0, 80) : ''
    const docNote = typeof req.body?.doc_note === 'string' ? req.body.doc_note.trim().slice(0, 300) : ''
    const docMeta = {
      ...(docLabel ? { doc_label: docLabel } : {}),
      ...(docNote ? { doc_note: docNote } : {})
    }

    const approvalMeta = isApprovalEvidence ? {
      category: 'approval_evidence',
      stage_event_id: req.body?.stage_event_id || null,
      cycle_id: req.body?.cycle_id || null,
      team_id: req.body?.team_id || null,
      team_name: req.body?.team_name || null,
      uploaded_during: APPROVAL_STAGES.has((req.body?.uploaded_during || '').toLowerCase())
        ? req.body.uploaded_during.toLowerCase()
        : null
    } : {}

    // Parse existing files or initialize empty array
    let existingFiles = receipt.files || []

    const uploadedFiles = []

    for (const file of req.files) {
      const fileData = {
        id: Date.now() + Math.random(), // Generate unique ID
        original_name: file.originalname,
        filename: file.filename,
        file_size: file.size,
        mime_type: file.mimetype,
        uploaded_by: req.user.sub,
        uploaded_at: new Date().toISOString(),
        ...docMeta,
        ...approvalMeta
      }

      existingFiles.push(fileData)
      uploadedFiles.push(fileData)
    }
    
    // Update the receipt with new files array
    await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      UPDATE receipt WITH { files: @files } IN receipts
    `, { id: receiptId, files: existingFiles })
    
    res.status(201).json({
      message: 'Files uploaded successfully',
      files: uploadedFiles
    })
    
  } catch (error) {
    console.error('Media upload error:', error)
    
    // Clean up uploaded files if database update fails
    if (req.files) {
      req.files.forEach(file => {
        try {
          fs.unlinkSync(file.path)
        } catch (unlinkError) {
          console.error('Failed to clean up file:', unlinkError)
        }
      })
    }
    
    res.status(500).json({ error: 'upload_failed', detail: error.message })
  }
})

// List media for receipt
router.get('/:id/media', requireAuth, async (req, res) => {
  try {
    const receiptId = req.params.id
    
    // Verify receipt exists and user has access
    const receiptRows = await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      LIMIT 1
      RETURN ${receiptMetaReturn}
    `, { id: receiptId })
    if (!receiptRows.length) {
      return res.status(404).json({ error: 'receipt_not_found' })
    }
    
    const receipt = receiptRows[0]
    if (!(await canViewReceiptMedia(req, receipt))) {
      return res.status(403).json({ error: 'forbidden' })
    }
    
    // Parse files from JSON column
    let mediaFiles = []
    try {
      if (receipt.files) {
        const filesData = receipt.files
        // Get user names for uploaded_by fields
        const userIds = [...new Set(filesData.map(f => f.uploaded_by))]
        const users = await q(`
          FOR user IN users
          FILTER user._key IN @userIds
          RETURN { id: user._key, name: user.name }
        `, { userIds })
        const userMap = users.reduce((acc, user) => {
          acc[user.id] = user.name
          return acc
        }, {})
        
        mediaFiles = filesData.map(file => ({
          ...file,
          uploaded_by_name: userMap[file.uploaded_by] || 'Unknown'
        }))
      }
    } catch (parseError) {
      console.warn('Failed to parse files JSON:', parseError)
      mediaFiles = []
    }
    
    res.json(mediaFiles)
    
  } catch (error) {
    console.error('Media list error:', error)
    res.status(500).json({ error: 'server_error', detail: error.message })
  }
})

// Download media file
router.get('/:id/media/:mediaId', requireAuth, async (req, res) => {
  try {
    const receiptId = req.params.id
    const mediaId = req.params.mediaId // Keep as string since it's generated as timestamp + random
    
    // Verify receipt exists and user has access
    const receiptRows = await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      LIMIT 1
      RETURN ${receiptMetaReturn}
    `, { id: receiptId })
    if (!receiptRows.length) {
      return res.status(404).json({ error: 'receipt_not_found' })
    }
    
    const receipt = receiptRows[0]
    if (!(await canViewReceiptMedia(req, receipt))) {
      return res.status(403).json({ error: 'forbidden' })
    }
    
    // Parse files from JSON column and find the specific media
    let mediaFile = null
    try {
      if (receipt.files) {
        const filesData = receipt.files
        mediaFile = filesData.find(file => String(file.id) === String(mediaId))
      }
    } catch (parseError) {
      console.warn('Failed to parse files JSON:', parseError)
    }
    
    if (!mediaFile) {
      return res.status(404).json({ error: 'media_not_found' })
    }
    
    // Construct file path
    const filePath = path.join(uploadsDir, mediaFile.filename)
    
    // Check if file exists
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'file_not_found' })
    }
    
    // Set appropriate headers
    res.setHeader('Content-Type', mediaFile.mime_type)
    res.setHeader('Content-Disposition', `attachment; filename="${mediaFile.original_name}"`)
    res.setHeader('Content-Length', mediaFile.file_size)
    
    // Stream the file
    const fileStream = fs.createReadStream(filePath)
    fileStream.pipe(res)
    
  } catch (error) {
    console.error('Media download error:', error)
    res.status(500).json({ error: 'server_error', detail: error.message })
  }
})

// Delete media file
router.delete('/:id/media/:mediaId', requireAuth, async (req, res) => {
  try {
    const receiptId = req.params.id
    const mediaId = req.params.mediaId // Keep as string since it's generated as timestamp + random
    
    // Verify receipt exists and user has access
    const receiptRows = await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      LIMIT 1
      RETURN ${receiptMetaReturn}
    `, { id: receiptId })
    if (!receiptRows.length) {
      return res.status(404).json({ error: 'receipt_not_found' })
    }
    
    const receipt = receiptRows[0]
    if (!(await canAccessReceiptMedia(req, receipt))) {
      return res.status(403).json({ error: 'forbidden' })
    }
    
    // Parse files from JSON column and find the specific media
    let filesData = receipt.files || []
    let mediaFile = null
    try {
      mediaFile = filesData.find(file => String(file.id) === String(mediaId))
    } catch (parseError) {
      console.warn('Failed to parse files JSON:', parseError)
    }
    
    if (!mediaFile) {
      return res.status(404).json({ error: 'media_not_found' })
    }
    
    // Remove the file from the array
    const updatedFiles = filesData.filter(file => String(file.id) !== String(mediaId))
    
    // Update the receipt with the new files array
    await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      UPDATE receipt WITH { files: @files } IN receipts
    `, { id: receiptId, files: updatedFiles })
    
    
    res.status(204).end()
    
  } catch (error) {
    console.error('Media delete error:', error)
    res.status(500).json({ error: 'server_error', detail: error.message })
  }
})

export default router
