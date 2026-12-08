import ExcelJS from 'exceljs'
import { q, getUserBranch } from '../../config/database.js'
import { CC_AQL } from '../../utils/receipt-aggregates.js'
import { BRANCH_CODE_AQL, BRANCH_NAME_AQL } from '../../utils/report-aql-fragments.js'
import { buildReceiptReportFilters } from './report-query-builders.js'
import { parseBranchCodes } from '../../utils/query-list.js'
import {
  appendXlsxHeaderBlock,
  styleXlsxHeaderRow,
  sendCsvReport,
  sendPdfReport
} from './report-export.js'

export const BRANCH_CC_EXPORT_HEADERS = ['Branch', 'Receipt Count', 'CC Collection']

function round2(n) {
  const num = Number(n) || 0
  return Math.round(num * 100) / 100
}

function normKey(v) {
  return String(v ?? '').trim().toLowerCase()
}

/**
 * Pure aggregation merger: initializes all active branches with 0 receipts and 0 CC,
 * merges aggregated receipt rows onto their matching branch, sorts branches A-Z,
 * and computes grand totals (including zero-activity branches).
 */
export function buildBranchCcReportData(allBranches = [], rawRows = []) {
  const entries = []
  const byCode = new Map()
  const byName = new Map()

  const register = (branchCode, branchName) => {
    const code = String(branchCode ?? '').trim()
    const name = String(branchName ?? '').trim() || code || 'Unknown'
    const entry = {
      branch_code: code || name,
      branch_name: name,
      receipt_count: 0,
      cc_collection: 0
    }
    entries.push(entry)
    if (code) byCode.set(normKey(code), entry)
    if (name) byName.set(normKey(name), entry)
    return entry
  }

  for (const b of allBranches) {
    const code = String(b?.branch_code ?? '').trim()
    const name = String(b?.branch_name ?? '').trim() || code || 'Unknown'
    const existing = (code && byCode.get(normKey(code))) || byName.get(normKey(name))
    if (!existing) {
      register(code, name)
    }
  }

  for (const r of rawRows) {
    const code = String(r?.branch_code ?? '').trim()
    const name = String(r?.branch_name ?? '').trim() || code || 'Unknown'
    let entry =
      (code && byCode.get(normKey(code))) ||
      (name && byName.get(normKey(name))) ||
      null

    if (!entry) {
      entry = register(code, name)
    }

    entry.receipt_count += Number(r?.receipt_count) || 0
    entry.cc_collection = round2(entry.cc_collection + (Number(r?.cc_collection) || 0))
  }

  entries.sort((a, b) =>
    a.branch_name.localeCompare(b.branch_name, undefined, { sensitivity: 'base', numeric: true })
  )

  let totalReceipts = 0
  let totalCc = 0
  for (const row of entries) {
    totalReceipts += row.receipt_count
    totalCc += row.cc_collection
  }

  return {
    rows: entries,
    totals: {
      total_branches: entries.length,
      total_receipts: totalReceipts,
      total_cc: round2(totalCc)
    }
  }
}

/**
 * Build export rows (Branch A-Z, Receipt Count, CC Collection) with Grand Total as last row.
 */
export function buildBranchCcExportRows(data) {
  const rows = Array.isArray(data?.rows) ? data.rows : []
  const totals = data?.totals || { total_receipts: 0, total_cc: 0 }
  const out = rows.map((r) => [
    r.branch_name,
    Number(r.receipt_count) || 0,
    round2(r.cc_collection)
  ])
  out.push([
    'Grand Total',
    Number(totals.total_receipts) || 0,
    round2(totals.total_cc)
  ])
  return out
}

/**
 * Run the Branch CC Report across all applicable active branches (including zero-activity branches).
 */
export async function runBranchCcReport(user, query = {}) {
  const { filterClause, bindVars } = await buildReceiptReportFilters(user, query, {})

  const branchCodes = parseBranchCodes(query)
  let branchFilter = 'FILTER branch.is_active == true'
  const branchBindVars = {}

  if (user?.role === 'employee' || user?.role === 'manager' || user?.role === 'branch') {
    const userBranch = await getUserBranch(user.sub)
    if (userBranch) {
      branchFilter += ' AND (branch.branch_code == @userBranch OR branch.branch_name == @userBranch OR branch._key == @userBranch)'
      branchBindVars.userBranch = userBranch
    }
  } else if (branchCodes.length > 0) {
    branchFilter += ' AND (branch.branch_code IN @branchCodes OR branch.branch_name IN @branchCodes OR branch._key IN @branchCodes)'
    branchBindVars.branchCodes = branchCodes
  }

  const [allBranches, rawRows] = await Promise.all([
    q(`
      FOR branch IN branches
      ${branchFilter}
      SORT branch.branch_name ASC
      RETURN {
        branch_code: (branch.branch_code != null && branch.branch_code != "") ? branch.branch_code : branch._key,
        branch_name: (branch.branch_name != null && branch.branch_name != "") ? branch.branch_name : (branch.branch_code || "Unknown")
      }
    `, branchBindVars),
    q(`
      FOR receipt IN receipts
      ${filterClause}
      LET b_name = ${BRANCH_NAME_AQL}
      LET b_code = ${BRANCH_CODE_AQL}
      COLLECT branch_name = (b_name != null && b_name != "" ? b_name : "Unknown"),
              branch_code = (b_code != null && b_code != "" ? b_code : "UNKNOWN")
      AGGREGATE receipt_count = LENGTH(1),
                cc_collection = SUM(${CC_AQL})
      RETURN {
        branch_code,
        branch_name,
        receipt_count,
        cc_collection
      }
    `, bindVars)
  ])

  return buildBranchCcReportData(allBranches, rawRows)
}

export function sendBranchCcCsvReport(res, filenameBase, data, meta) {
  const rows = buildBranchCcExportRows(data)
  sendCsvReport(res, filenameBase, BRANCH_CC_EXPORT_HEADERS, rows, meta)
}

export async function sendBranchCcXlsxReport(res, filenameBase, data, meta) {
  const stamp = new Date().toISOString().split('T')[0]
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('Branch CC Report')

  const headerRowIndex = appendXlsxHeaderBlock(sheet, meta)
  if (headerRowIndex > 1) {
    for (let r = 1; r <= 4; r++) {
      sheet.mergeCells(r, 1, r, 3)
    }
  }
  styleXlsxHeaderRow(sheet, headerRowIndex, BRANCH_CC_EXPORT_HEADERS)

  const headerRow = sheet.getRow(headerRowIndex)
  headerRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' }
  headerRow.getCell(2).alignment = { horizontal: 'right', vertical: 'middle' }
  headerRow.getCell(3).alignment = { horizontal: 'right', vertical: 'middle' }

  const exportRows = buildBranchCcExportRows(data)
  exportRows.forEach((rowVals, idx) => {
    const isTotal = idx === exportRows.length - 1
    const row = sheet.addRow(rowVals)
    row.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' }
    row.getCell(2).alignment = { horizontal: 'right', vertical: 'middle' }
    row.getCell(2).numFmt = '#,##0'
    row.getCell(3).alignment = { horizontal: 'right', vertical: 'middle' }
    row.getCell(3).numFmt = '#,##0.00'

    if (isTotal) {
      row.font = { bold: true }
      for (let c = 1; c <= 3; c++) {
        row.getCell(c).fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFF0F0F0' }
        }
        row.getCell(c).border = {
          top: { style: 'medium', color: { argb: 'FF888888' } },
          bottom: { style: 'thin', color: { argb: 'FF888888' } }
        }
      }
    }
    row.commit()
  })

  sheet.getColumn(1).width = 30
  sheet.getColumn(2).width = 16
  sheet.getColumn(3).width = 20

  const buf = await workbook.xlsx.writeBuffer()
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  )
  res.setHeader('Content-Disposition', `attachment; filename="${filenameBase}_${stamp}.xlsx"`)
  res.send(Buffer.from(buf))
}

export async function sendBranchCcPdfReport(res, filenameBase, data, meta) {
  const rows = buildBranchCcExportRows(data)
  await sendPdfReport(res, filenameBase, BRANCH_CC_EXPORT_HEADERS, rows, meta)
}

