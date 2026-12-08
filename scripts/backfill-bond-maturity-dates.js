#!/usr/bin/env node
/**
 * Backfill Bond/NCD maturity dates from receipt date + bond_tenure_months.
 *
 * Usage:
 *   node scripts/backfill-bond-maturity-dates.js              # dry-run (default), missing maturity dates only
 *   node scripts/backfill-bond-maturity-dates.js --apply      # persist updates for receipts missing maturity date
 *   node scripts/backfill-bond-maturity-dates.js --apply --overwrite  # recalculate even if maturity date is already set
 */

import dotenv from 'dotenv'
import { q } from '../config/database.js'
import { computeBondMaturityDate } from '../services/reports/report-date-helpers.js'

dotenv.config()

const args = new Set(process.argv.slice(2))
const apply = args.has('--apply')
const overwrite = args.has('--overwrite')

async function main() {
  console.log(`[backfill-bond-maturity] mode=${apply ? 'APPLY' : 'DRY-RUN'}, overwrite=${overwrite}`)

  const receipts = await q(`
    FOR r IN receipts
      FILTER r.is_deleted != true
      LET cat = UPPER(TO_STRING(r.product.category != null ? r.product.category : r.product_category))
      FILTER cat IN ['BOND', 'NCD']
      RETURN r
  `)

  let scanned = 0
  let eligible = 0
  let updated = 0
  let skippedExisting = 0
  let skippedNoTenure = 0

  for (const r of receipts) {
    scanned++
    const rawTenure = r.product_details?.bond?.instrument?.tenure_months ?? r.bond_tenure_months
    const tenure = rawTenure != null && rawTenure !== '' ? Number(rawTenure) : null
    if (!Number.isFinite(tenure) || tenure <= 0) {
      skippedNoTenure++
      continue
    }

    const existingMaturity =
      r.product_details?.bond?.instrument?.maturity_date ||
      r.bond_maturity_date ||
      r.bond_details?.maturity_date ||
      null

    if (existingMaturity && !overwrite) {
      skippedExisting++
      continue
    }

    const receiptDate = r.date || (r.created_at ? String(r.created_at).slice(0, 10) : null)
    const computedMaturity = computeBondMaturityDate(receiptDate, tenure)
    if (!computedMaturity) {
      skippedNoTenure++
      continue
    }

    if (existingMaturity === computedMaturity) {
      skippedExisting++
      continue
    }

    eligible++
    if (eligible <= 15) {
      console.log(
        `  receipt=${r._key} (${r.receipt_no || '-'}) date=${receiptDate} tenure=${tenure}m: ${existingMaturity || 'null'} -> ${computedMaturity}`
      )
    }

    if (apply) {
      const basePd = (r.product_details && typeof r.product_details === 'object') ? r.product_details : {}
      const bond = { ...(basePd.bond && typeof basePd.bond === 'object' ? basePd.bond : {}) }
      const instrument = { ...(bond.instrument && typeof bond.instrument === 'object' ? bond.instrument : {}) }
      instrument.maturity_date = computedMaturity
      instrument.tenure_months = tenure

      const patch = {
        bond_maturity_date: computedMaturity,
        renewal_due_date: computedMaturity,
        bond_tenure_months: tenure,
        product_details: { ...basePd, bond: { ...bond, instrument } },
        pdf_data: null,
        pdf_generated_at: null,
        updated_at: new Date().toISOString()
      }

      if (r.bond_details && typeof r.bond_details === 'object') {
        patch.bond_details = { ...r.bond_details, maturity_date: computedMaturity }
      }

      await q(
        'FOR r IN receipts FILTER r._key == @key UPDATE r WITH @patch IN receipts',
        { key: r._key, patch }
      )
      updated++
    }
  }

  console.log('[backfill-bond-maturity] summary:', {
    scanned,
    eligible,
    updated,
    skippedExisting,
    skippedNoTenure
  })
}

main().catch((err) => {
  console.error('[backfill-bond-maturity] fatal error:', err)
  process.exit(1)
})
