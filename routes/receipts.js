import express from 'express'
import fs from 'fs'
import path from 'path'
import { q, getCollection, getUserBranch, normalizeBranchName, getBranchIdentifiersForFilter } from '../config/database.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { uploadMultiple, uploadsDir } from '../middleware/upload.js'
import { validateRequired, validatePositiveNumber, validateDate } from '../utils/validators.js'
import { normalizeReceiptCategory } from '../utils/receipt-category.js'
import {
  applyReceiptCategoryFilter,
  applyMfTxnTypeOrModeFilter
} from '../utils/receipt-filters.js'
import { effectiveDateExprAql, normalizeDateForCompareAql } from '../utils/date-basis.js'
import { PENDING_RECEIPT_FILTER_AQL } from '../services/reports/receipt-scope-filter.js'
import { publishEvent } from '../services/task-events.js'
import {
  submit as engineSubmit,
  routeToTeam as engineRouteToTeam,
  completeReceipt as engineCompleteReceipt,
  rejectToCreator as engineRejectToCreator,
  adminOverride as engineAdminOverride,
  getReceiptHistory as engineGetHistory,
  resolveIntakeTeam as engineResolveIntakeTeam,
  isReceiptEditable,
  EngineError
} from '../services/receipt-stage-engine.js'
import { getAppConfig } from './app-config.js'
import { evaluateReceiptCCSI } from '../services/cc-si-engine.js'
import { computeBondMaturityDate } from '../services/reports/report-date-helpers.js'

function normalizeTenureUnit(u) {
  const v = String(u || '').trim().toLowerCase()
  if (v === 'day' || v === 'days') return 'days'
  return 'months'
}

const router = express.Router()

// Create new receipt
router.post('/', requireAuth, uploadMultiple, async (req, res) => {
  try {
    // When FormData is used (file upload), payload is sent as JSON string; otherwise req.body is the receipt
    const rawBody = req.body || {}
    let d
    if (typeof rawBody.payload === 'string') {
      try {
        d = JSON.parse(rawBody.payload)
      } catch (parseErr) {
        console.warn('Receipt payload parse error:', parseErr.message)
        d = {}
      }
    } else {
      d = rawBody
    }
    // If payload was missing (e.g. multipart body not populated by multer), receipt would lack required fields; ensure we have an object
    if (!d || typeof d !== 'object') {
      d = {}
    }
    const today = new Date().toISOString().slice(0, 10)

    // Validate required fields
    const receiptNoValidation = validateRequired(d.receiptNo || d.receipt_no, 'Receipt number')
    if (!receiptNoValidation.valid) {
      return res.status(400).json({ error: 'validation_error', detail: receiptNoValidation.error })
    }

    // Validate investor ID
    const investorIdValidation = validateRequired(d.investorId || d.investor_id, 'Investor ID')
    if (!investorIdValidation.valid) {
      return res.status(400).json({ error: 'validation_error', detail: investorIdValidation.error })
    }

    // Validate investment amount if provided
    if (d.investmentAmount || d.investment_amount || d.amount) {
      const amountValidation = validatePositiveNumber(
        d.investmentAmount || d.investment_amount || d.amount,
        'Investment amount',
        false
      )
      if (!amountValidation.valid) {
        return res.status(400).json({ error: 'validation_error', detail: amountValidation.error })
      }
    }

    // Validate date if provided
    const dateValue = d.date === '{{today}}' ? today : d.date
    if (dateValue) {
      const dateValidation = validateDate(dateValue, 'Receipt date', false)
      if (!dateValidation.valid) {
        return res.status(400).json({ error: 'validation_error', detail: dateValidation.error })
      }
    }

    // Validate product category specific fields
    const productCategory = d.product_category || d.productCategory

    if (productCategory === 'MF') {
      // Mutual Fund validations
      if (!d.schemeName && !d.scheme_name) {
        return res.status(400).json({ error: 'validation_error', detail: 'Scheme name is required for Mutual Funds' })
      }
      if (!d.investmentAmount && !d.investment_amount && !d.amount) {
        return res.status(400).json({ error: 'validation_error', detail: 'Investment amount is required for Mutual Funds' })
      }
      // mode is legacy; prefer txn_type but keep backward compatibility
      const hasLegacyMode = !!(d.mode || d.mode_type || d.investment_mode)
      const hasTxnType =
        !!(d.txn_type || d.txnType || d.transaction_type || d.transactionType) ||
        !!d.type // sometimes provided as generic transaction type
      if (!hasLegacyMode && !hasTxnType) {
        return res.status(400).json({ error: 'validation_error', detail: 'txn_type (or legacy mode) is required for Mutual Funds' })
      }
    } else if (productCategory === 'INS') {
      // Insurance validations
      if (!d.issuerCompany && !d.issuer_company) {
        return res.status(400).json({ error: 'validation_error', detail: 'Issuer company is required for Insurance' })
      }
      if (!d.investmentAmount && !d.investment_amount && !d.amount) {
        return res.status(400).json({ error: 'validation_error', detail: 'Premium amount is required for Insurance' })
      }
    } else if (productCategory === 'FD') {
      // Fixed Deposit validations - support both old and new field names
      const hasIssuer = d.issuerCompany || d.issuer_company || d.fd_issuer_name || d.fd_issuer_key
      if (!hasIssuer) {
        return res.status(400).json({ error: 'validation_error', detail: 'Company name is required for Fixed Deposit' })
      }
      const hasAmount = d.investmentAmount || d.investment_amount || d.amount || d.fd_deposit_amount
      if (!hasAmount) {
        return res.status(400).json({ error: 'validation_error', detail: 'Deposit amount is required for Fixed Deposit' })
      }
      const hasRoi = d.roi || d.roi_percent || d.fd_total_rate_pa || d.fd_locked_interest_rate_pa
      if (!hasRoi) {
        return res.status(400).json({ error: 'validation_error', detail: 'Interest rate is required for Fixed Deposit' })
      }
      const hasPeriod = d.depositPeriodYM || d.deposit_period_ym || d.fd_tenure_months || d.fd_tenure_value
      if (!hasPeriod) {
        return res.status(400).json({ error: 'validation_error', detail: 'Deposit period is required for Fixed Deposit' })
      }
    } else if (productCategory === 'BOND') {
      // Bonds validations
      if (!d.issuerCompany && !d.issuer_company) {
        return res.status(400).json({ error: 'validation_error', detail: 'Issuer company is required for Bonds' })
      }
      if (!d.investmentAmount && !d.investment_amount && !d.amount) {
        return res.status(400).json({ error: 'validation_error', detail: 'Investment amount is required for Bonds' })
      }
    } else if (productCategory === 'MISC') {
      // Misc Services validations
      if (!d.service_name && !d.serviceName) {
        return res.status(400).json({ error: 'validation_error', detail: 'Service name is required for Misc Services' })
      }
      const servicePrice = parseFloat(d.service_price || d.servicePrice || d.investmentAmount || d.investment_amount || d.amount || 0)
      if (!servicePrice || servicePrice <= 0) {
        return res.status(400).json({ error: 'validation_error', detail: 'Service price is required and must be greater than 0 for Misc Services' })
      }
    }

    // Replace placeholders if needed
    const receiptNo = (d.receiptNo || d.receipt_no || '').replace('{{today}}', today)
    const date = d.date === '{{today}}' ? today : d.date || null

    // Calculate CC and SI monetary values
    let collectionCredit = 0
    let serviceIncome = 0
    let ccSiRuleId = null
    let ccSiRuleLabel = null

    // For MISC, use service_price; for others, use investment_amount, fd_deposit_amount, or bond_investment_amount
    const investmentAmount = productCategory === 'MISC'
      ? parseFloat(d.service_price || d.servicePrice || d.investmentAmount || d.investment_amount || d.amount || 0)
      : parseFloat(d.investmentAmount || d.investment_amount || d.amount || d.fd_deposit_amount || d.bond_investment_amount || d.bondInvestmentAmount || (d.product_details?.bond?.transaction?.amount) || 0)

    const txnTypeRaw = (d.txn_type || d.txnType || d.fd_transaction_type || d.bond_transaction_type || d.transaction_type || d.transactionType || d.mode || '').toString().trim()
    const isSipTxn = txnTypeRaw.toUpperCase() === 'SIP' || !!(d.sip_frequency || d.sip_start_date)

    // Check if explicit CC/SI values were provided in the frontend payload
    const explicitCC = d.collection_credit ?? d.cc_amount ?? d.cc
    const explicitSI = d.service_income ?? d.si_amount ?? d.si
    const hasExplicitCC = explicitCC !== undefined && explicitCC !== null && explicitCC !== '' && !isNaN(Number(explicitCC))
    const hasExplicitSI = explicitSI !== undefined && explicitSI !== null && explicitSI !== '' && !isNaN(Number(explicitSI))

    if (hasExplicitCC) {
      collectionCredit = parseFloat(explicitCC)
    }
    if (hasExplicitSI) {
      serviceIncome = parseFloat(explicitSI)
    }

    // 1. Evaluate via CC & SI Rule Engine
    // Always run when explicit values are missing, came from a rule preview (cc_si_rule_label), or both are 0
    // so differential rules (e.g. Switch Over Target - Source floored at 0%) are authoritatively evaluated
    // and set ccSiRuleId (preventing the scheme-percentage fallback below from overwriting a legitimate 0).
    const shouldEvaluateRuleEngine =
      !hasExplicitCC ||
      !hasExplicitSI ||
      Boolean(d.cc_si_rule_label) ||
      collectionCredit === 0 ||
      serviceIncome === 0

    if (shouldEvaluateRuleEngine) {
      try {
        const evaluated = await evaluateReceiptCCSI({
          ...d,
          product_category: productCategory,
          investment_amount: investmentAmount,
          txn_type: isSipTxn ? 'SIP' : (txnTypeRaw || 'LUMPSUM'),
          date: date
        })
        if (evaluated && evaluated.rule_id) {
          if (!hasExplicitCC || d.cc_si_rule_label || collectionCredit === 0) {
            collectionCredit = evaluated.cc_amount
          }
          if (!hasExplicitSI || d.cc_si_rule_label || serviceIncome === 0) {
            serviceIncome = evaluated.si_amount
          }
          ccSiRuleId = evaluated.rule_id
          ccSiRuleLabel = evaluated.rule_label
        }
      } catch (ruleErr) {
        console.warn('CC/SI Rule evaluation error during receipt creation:', ruleErr.message)
      }
    }

    if (d.cc_si_rule_label && !ccSiRuleLabel) {
      ccSiRuleLabel = d.cc_si_rule_label
    }


    // 2. Secondary fallback: calculate from scheme percentages ONLY when no CC/SI rule matched
    if (!ccSiRuleId && investmentAmount > 0 && collectionCredit === 0 && serviceIncome === 0) {
      try {
        if (productCategory === 'MF') {
          // Use target scheme for CC/SI when present (e.g. STP target, Switch To scheme); else primary scheme
          const schemeCodeForCcSi = d.stp_target_scheme_code || d.switch_to_scheme_code || d.scheme_code
          if (schemeCodeForCcSi) {
            const mfSchemes = await q(`
              FOR scheme IN mf_schemes
              FILTER scheme.scheme_code == @scheme_code
              LIMIT 1
              RETURN { cc: scheme.cc || 0, si: scheme.si || 0 }
            `, { scheme_code: schemeCodeForCcSi })

            if (mfSchemes.length > 0) {
              const scheme = mfSchemes[0]
              const ccPercent = parseFloat(scheme.cc || 0)
              const siPercent = parseFloat(scheme.si || 0)
              // Use target scheme CC% directly for Switch Over & STP
              collectionCredit = Math.round(((ccPercent / 100) * investmentAmount) * 100) / 100
              serviceIncome = Math.round(((siPercent / 100) * investmentAmount) * 100) / 100
              ccSiRuleLabel = `Target Scheme: ${schemeCodeForCcSi} (${ccPercent}% CC, ${siPercent}% SI)`
            }
          }
        } else if (productCategory === 'FD' && d.fd_issuer_key && d.fd_scheme_id) {
          // Fetch FD issuer/scheme to get CC and SI percentages.
          // Prefer rate-slab level CC/SI; fall back to scheme-level CC/SI for backward compatibility.
          const fdIssuers = await q(`
            FOR issuer IN fd_issuers
            FILTER issuer._key == @issuer_key
            LIMIT 1
            RETURN issuer
          `, { issuer_key: d.fd_issuer_key })

          if (fdIssuers.length > 0) {
            const issuer = fdIssuers[0]
            const scheme = issuer.schemes?.find(s => s.scheme_id === d.fd_scheme_id)
            if (scheme) {
              let ccPercent = 0
              let siPercent = 0

              // Try to locate matching rate slab based on tenure and payout frequency
              const slabs = Array.isArray(scheme.rate_slabs) ? scheme.rate_slabs : []
              const unit = normalizeTenureUnit(d.fd_tenure_unit)
              const tenureValue = d.fd_tenure_value != null ? Number(d.fd_tenure_value) : (d.fd_tenure_months != null ? Number(d.fd_tenure_months) : null)
              const payoutFrequency = d.fd_payout_frequency || null

              let matchedSlab = null
              if (tenureValue && payoutFrequency && slabs.length > 0) {
                matchedSlab = slabs.find((slab) => {
                  if (slab.is_active === false) return false
                  if (slab.payout_frequency_type !== payoutFrequency) return false
                  const slabUnit = normalizeTenureUnit(slab.tenure_unit)
                  if (slabUnit !== unit) return false
                  if (unit === 'days') {
                    const min = Number(slab.tenure_min_days)
                    const max = Number(slab.tenure_max_days)
                    if (!Number.isFinite(min) || !Number.isFinite(max)) return false
                    return min <= tenureValue && max >= tenureValue
                  }
                  const min = Number(slab.tenure_min_months)
                  const max = Number(slab.tenure_max_months)
                  if (!Number.isFinite(min) || !Number.isFinite(max)) return false
                  return min <= tenureValue && max >= tenureValue
                })
              }

              if (matchedSlab && (matchedSlab.cc !== undefined || matchedSlab.si !== undefined)) {
                ccPercent = parseFloat(matchedSlab.cc || 0)
                siPercent = parseFloat(matchedSlab.si || 0)
              } else {
                // Fallback: use scheme-level CC/SI if configured
                ccPercent = parseFloat(scheme.cc || 0)
                siPercent = parseFloat(scheme.si || 0)
              }

              if (!Number.isNaN(ccPercent) && ccPercent !== 0) {
                collectionCredit = Math.round(((ccPercent / 100) * investmentAmount) * 100) / 100 // Round to 2 decimal places
              }
              if (!Number.isNaN(siPercent) && siPercent !== 0) {
                serviceIncome = Math.round(((siPercent / 100) * investmentAmount) * 100) / 100 // Round to 2 decimal places
              }
            }
          }
        } else if (productCategory === 'INS' && d.insurance_issuer_key && d.insurance_product_id) {
          // Fetch insurance product to get CC and SI (optionally by Premium Payment Term / PPT slab)
          const insuranceIssuers = await q(`
            FOR issuer IN insurance_issuers
            FILTER issuer._key == @insurance_issuer_key
            LIMIT 1
            RETURN issuer
          `, { insurance_issuer_key: d.insurance_issuer_key })

          if (insuranceIssuers.length > 0) {
            const issuer = insuranceIssuers[0]
            const product = issuer.products?.find(p => p.product_id === d.insurance_product_id)
            if (product) {
              let ccPercent = parseFloat(product.cc || 0)
              let siPercent = parseFloat(product.si || 0)
              const pptSlabs = product.ppt_slabs && Array.isArray(product.ppt_slabs) ? product.ppt_slabs : []
              const pptRaw = d.insurance_premium_payment_term ?? d.insurance_premium_payment_term_years ?? d.insurance_premium_pay_term ?? d.premium_payment_term
              const pptStr = pptRaw != null ? String(pptRaw).trim().toLowerCase() : ''
              const pptYears = typeof pptRaw === 'number' && !Number.isNaN(pptRaw) ? pptRaw : (parseInt(pptRaw, 10) || null)
              if (pptSlabs.length > 0) {
                const singleOrZero = pptStr === 'single premium' || pptStr === 'single' || pptYears === 0 || pptRaw === null || pptRaw === ''
                const limitedPay = pptStr === 'limited pay' || pptStr === 'limited'
                let slab = null
                if (singleOrZero) {
                  slab = pptSlabs.find(s => s.ppt_type === 'Single Premium')
                } else if (limitedPay) {
                  slab = pptSlabs.find(s => s.ppt_type === 'Limited Pay')
                } else if (pptYears != null && !Number.isNaN(pptYears)) {
                  slab = pptSlabs.find(s => {
                    if (s.ppt_type !== 'PPT') return false
                    const min = s.ppt_years_min != null ? Number(s.ppt_years_min) : null
                    const max = s.ppt_years_max != null ? Number(s.ppt_years_max) : null
                    if (min != null && pptYears < min) return false
                    if (max != null && pptYears > max) return false
                    return true
                  })
                }
                if (slab) {
                  ccPercent = parseFloat(slab.cc ?? product.cc ?? 0)
                  siPercent = parseFloat(slab.si ?? product.si ?? 0)
                }
              }
              collectionCredit = Math.round(((ccPercent / 100) * investmentAmount) * 100) / 100 // Round to 2 decimal places
              serviceIncome = Math.round(((siPercent / 100) * investmentAmount) * 100) / 100 // Round to 2 decimal places
            }
          }
        } else if (productCategory === 'MISC') {
          // Fetch misc services scheme to get CC and SI percentages based on price range
          const miscSchemes = await q(`
            FOR scheme IN misc_services_schemes
            FILTER scheme.is_active == true
            LIMIT 1
            RETURN scheme
          `)

          if (miscSchemes.length > 0 && miscSchemes[0].price_ranges && miscSchemes[0].price_ranges.length > 0) {
            const scheme = miscSchemes[0]
            const servicePrice = parseFloat(d.service_price || d.servicePrice || investmentAmount)

            // Find matching price range
            const matchingRange = scheme.price_ranges.find(range => {
              const minPrice = parseFloat(range.min_price)
              const maxPrice = parseFloat(range.max_price)
              return servicePrice >= minPrice && servicePrice <= maxPrice
            })

            if (matchingRange) {
              const ccPercent = parseFloat(matchingRange.cc || 0)
              const siPercent = parseFloat(matchingRange.si || 0)
              collectionCredit = Math.round(((ccPercent / 100) * servicePrice) * 100) / 100 // Round to 2 decimal places
              serviceIncome = Math.round(((siPercent / 100) * servicePrice) * 100) / 100 // Round to 2 decimal places
            }
          }
        } else if ((productCategory === 'BOND' || productCategory === 'NCD') && (d.bond_issuer_key || d.issuer_key || d.bond_scheme_id || d.scheme_id || d.bond_scheme_name || d.scheme_name || d.schemeName)) {
          // Fetch Bond/NCD issuer/scheme to get CC and SI percentages
          const issuerKey = d.bond_issuer_key || d.issuer_key
          const schemeId = d.bond_scheme_id || d.scheme_id
          const schemeName = d.bond_scheme_name || d.scheme_name || d.schemeName

          let issuers = []
          if (issuerKey) {
            issuers = await q(`
              FOR issuer IN ncd_bond_issuers
              FILTER issuer._key == @issuer_key
              LIMIT 1
              RETURN issuer
            `, { issuer_key: issuerKey })
          } else {
            issuers = await q(`
              FOR issuer IN ncd_bond_issuers
              FILTER (issuer.schemes != null AND (
                issuer.schemes[*].scheme_id ANY == @scheme_id OR 
                issuer.schemes[*].scheme_name ANY == @scheme_name
              ))
              LIMIT 1
              RETURN issuer
            `, { scheme_id: schemeId || '', scheme_name: schemeName || '' })
          }

          if (issuers.length > 0) {
            const issuer = issuers[0]
            const scheme = (issuer.schemes || []).find(s => 
              (schemeId && String(s.scheme_id) === String(schemeId)) || 
              (schemeName && (s.scheme_name === schemeName || s.description_short === schemeName))
            )
            if (scheme) {
              const ccPercent = parseFloat(scheme.cc || 0)
              const siPercent = parseFloat(scheme.si || 0)
              if (!Number.isNaN(ccPercent) && ccPercent !== 0) {
                collectionCredit = Math.round(((ccPercent / 100) * investmentAmount) * 100) / 100
              }
              if (!Number.isNaN(siPercent) && siPercent !== 0) {
                serviceIncome = Math.round(((siPercent / 100) * investmentAmount) * 100) / 100
              }
              if (ccPercent > 0 || siPercent > 0) {
                ccSiRuleLabel = `Bond Scheme: ${scheme.scheme_name || scheme.scheme_id} (${ccPercent}% CC, ${siPercent}% SI)`
              }
            }
          }
        }
      } catch (error) {
        console.error('Error calculating CC/SI from scheme:', error)
      }
    }

    // ============================================
    // BUILD STRUCTURED RECEIPT SCHEMA
    // ============================================

    // Employee Information
    const employee = {
      code: d.empCode || d.emp_code || null,
      name: d.employeeName || d.employee_name || null,
      branch: d.branch || null
    }

    // Investor Information
    const investorAddress = d.investorAddress || d.investor_address || ''
    const addressParts = investorAddress.split('\n').filter(Boolean)
    const investor = {
      id: d.investorId || d.investor_id || null,
      name: d.investorName || d.investor_name || null,
      address: {
        line1: addressParts[0] || null,
        line2: addressParts[1] || null,
        line3: addressParts[2] || null,
        city: d.city || null,
        state: d.state || null,
        pin_code: d.pinCode || d.pin_code || null,
        country: d.country || 'India'
      },
      pan: d.pan || null,
      email: d.email || null,
      mobile: d.mobile || null
    }

    // Product Information
    const product = {
      category: productCategory || null,
      name: productCategory === 'MISC'
        ? (d.service_name || d.serviceName || null)
        : (d.schemeName || d.scheme_name || d.fd_scheme_name || null),
      option: d.schemeOption || d.scheme_option || null,
      folio_number: d.folio_number || d.folioNumber || null,
      has_existing_folio: d.has_existing_folio !== undefined ? d.has_existing_folio : (d.hasExistingFolio !== undefined ? d.hasExistingFolio : null)
    }

    const txnTypeForMode =
      d.txnType || d.txn_type || d.transaction_type || d.transactionType || null

    const deriveModeFromTxnType = (raw) => {
      const v = String(raw || '').trim()
      if (!v) return null
      const upper = v.toUpperCase()

      // Switch Over
      if (upper === 'SWITCHOVER' || v === 'Switch Over') return 'Switch Over'

      // Lump Sum (normalize Lumpsum -> Lump Sum)
      if (v === 'Lumpsum' || v === 'LumpSum' || v === 'Lump Sum') return 'Lump Sum'
      if (upper === 'LUMPSUM') return 'Lump Sum'

      // SIP / SWP / STP
      if (v === 'SIP' || v === 'SWP' || v === 'STP') return v

      return v
    }

    const isStpTxn = (d.txnType || d.txn_type || d.transaction_type || '') === 'STP' || Boolean(d.stp_frequency || d.stp_original_amount || d.stp_amount)
    const effectiveTxnAmount = (isStpTxn && d.stp_original_amount) ? d.stp_original_amount : (investmentAmount || null)

    // Transaction Details (mode is MF-only; FD/INS/BOND do not use mode)
    const transaction = {
      type: d.txnType || d.txn_type || d.fd_transaction_type || d.transaction_type || 'Fresh',
      // `mode` is deprecated. MF behaviour is determined via `txn_type` (+ sip/swp/stp frequency fields).
      mode: null,
      amount: effectiveTxnAmount,
      units_or_amount: d.unitsOrAmount || d.units_or_amount || null,
      date: date || null,
      from_text: d.from || d.from_text || null,
      to_text: d.to || d.to_text || null,
      period_installments: d.period_installments || d.sip_stp_swp_period || null,
      installments_count: d.noOfInstallments || d.installments_count || null
    }

    // SIP Details
    if (transaction.type === 'SIP' || transaction.mode === 'SIP' || d.sip_frequency) {
      transaction.sip = {
        frequency: d.sip_frequency || null,
        start_date: d.sip_start_date || null,
        end_date: d.sip_end_date || null,
        is_perpetual: d.sip_is_perpetual !== undefined ? d.sip_is_perpetual : false
      }
    }

    // SWP Details
    if (transaction.type === 'SWP' || transaction.mode === 'SWP' || d.swp_frequency) {
      transaction.swp = {
        frequency: d.swp_frequency || null,
        start_date: d.swp_start_date || null,
        amount: d.swp_amount || null
      }
    }

    // STP Details
    if (transaction.type === 'STP' || transaction.mode === 'STP' || d.stp_frequency || d.stp_original_amount || d.stp_amount) {
      transaction.stp = {
        // Source = selected receipt scheme, Target = selected STP target scheme
        from_scheme_code: d.scheme_code || null,
        from_scheme_name: d.schemeName || d.scheme_name || null,
        to_scheme_code: d.stp_target_scheme_code || null,
        to_scheme_name: d.stp_target_scheme_name || null,
        frequency: d.stp_frequency || null,
        start_date: d.stp_start_date || null,
        amount: d.stp_amount || null,
        original_amount: d.stp_original_amount || null
      }
    }

    // Switch Over Details
    if (transaction.type === 'Switch Over' || d.switch_from_scheme_code) {
      transaction.switch_over = {
        from_scheme_code: d.switch_from_scheme_code || null,
        from_scheme_name: d.switch_from_scheme_name || null,
        to_scheme_code: d.switch_to_scheme_code || d.scheme_code || null,
        to_scheme_name: d.switch_to_scheme_name || d.schemeName || d.scheme_name || null,
        type: d.switch_type || null,
        value: d.switch_value || null
      }
    }

    // Product-Specific Details
    const productDetails = {}

    // MF Details
    if (productCategory === 'MF') {
      const validMfAmcCategories = ['MF', 'SIF', 'PMS', 'AIF', 'GIFT_CITY_FUNDS']
      const mfAmcCategory = (d.mf_amc_category && validMfAmcCategories.includes(d.mf_amc_category)) ? d.mf_amc_category : 'MF'
      const mfAmcMinInvestment = d.mf_amc_category_min_investment != null ? parseFloat(d.mf_amc_category_min_investment) : null
      productDetails.mf = {
        amc_category: mfAmcCategory,
        min_investment: Number.isFinite(mfAmcMinInvestment) ? mfAmcMinInvestment : null,
        amc: {
          code: d.amc_code || null,
          name: d.amc_name || null
        },
        scheme: {
          code: d.scheme_code || null,
          name: d.schemeName || d.scheme_name || null,
          category: d.scheme_category || null,
          sub_category: d.scheme_sub_category || null,
          plan: d.scheme_plan || null,
          type: d.scheme_type || null,
          is_nfo: d.scheme_is_nfo !== undefined ? d.scheme_is_nfo : false
        }
      }
    }

    // FD Details
    if (productCategory === 'FD') {
      const fdTenureUnit = normalizeTenureUnit(d.fd_tenure_unit)
      const fdTenureValue = d.fd_tenure_value != null ? Number(d.fd_tenure_value) : (d.fd_tenure_months != null ? Number(d.fd_tenure_months) : null)
      productDetails.fd = {
        issuer: {
          key: d.fd_issuer_key || null,
          name: d.fd_issuer_name || null,
          type: d.fd_issuer_type || null
        },
        scheme: {
          id: d.fd_scheme_id || null,
          name: d.fd_scheme_name || null,
          is_cumulative: d.fd_is_cumulative !== undefined ? d.fd_is_cumulative : false
        },
        deposit: {
          amount: d.fd_deposit_amount || null,
          tenure_months: fdTenureUnit === 'months' ? (d.fd_tenure_months || fdTenureValue || null) : null,
          tenure_unit: fdTenureValue != null ? fdTenureUnit : null,
          tenure_value: fdTenureValue != null ? fdTenureValue : null,
          payout_frequency: d.fd_payout_frequency || null,
          booking_date: d.fd_booking_date || null,
          deposit_date: d.fd_deposit_date || null
        },
        rates: {
          base_rate_pa: d.fd_base_rate_pa || null,
          senior_citizen_bonus: d.fd_senior_citizen_bonus || null,
          women_bonus: d.fd_women_bonus || null,
          renewal_bonus: d.fd_renewal_bonus || null,
          total_rate_pa: d.fd_total_rate_pa || null,
          locked_interest_rate_pa: d.fd_locked_interest_rate_pa || null,
          effective_yield_pa: d.fd_effective_yield_pa || null
        },
        maturity: {
          amount: d.fd_maturity_amount || null,
          date: d.fd_maturity_date || null,
          periodic_payout: d.fd_periodic_payout || null,
          total_interest: d.fd_total_interest || null
        },
        tax: {
          tds_applicable: d.fd_tds_applicable !== undefined ? d.fd_tds_applicable : null,
          form_121: d.fd_form_121 !== undefined ? d.fd_form_121 : (d.fd_form_15g_15h !== undefined ? d.fd_form_15g_15h : null),
          form_15g_15h: d.fd_form_121 !== undefined ? d.fd_form_121 : (d.fd_form_15g_15h !== undefined ? d.fd_form_15g_15h : null)
        },
        application: {
          number: d.fd_application_number || null,
          transaction_type: d.fd_transaction_type || 'Fresh',
          renewal: d.fd_transaction_type === 'Renewal' ? {
            investment_type: d.fd_renewal_investment_type || null,
            additional_amount: d.fd_renewal_additional_amount || null
          } : null
        }
      }
    }

    // Insurance Details
    if (productCategory === 'INS') {
      const policyPeriodRaw = d.insurance_policy_period ?? d.insurancePolicyPeriod ?? null
      const policyPeriodNum = policyPeriodRaw != null && String(policyPeriodRaw).trim() !== '' ? Number(policyPeriodRaw) : null
      const policyPeriodYears = Number.isFinite(policyPeriodNum) ? policyPeriodNum : null

      productDetails.insurance = {
        issuer: {
          key: d.insurance_issuer_key || null,
          name: d.issuerCompany || d.issuer_company || null,
          type: d.issuerCategory || d.issuer_category || 'Insurance'
        },
        product: {
          id: d.insurance_product_id || null,
          name: d.insurance_product_name || d.scheme_name || null,
          category: d.insurance_category || null,
          sub_category: d.insurance_sub_category || null
        },
        policy: {
          number: d.folioPolicyNo || d.folio_policy_no || d.insurance_policy_number || null,
          type: d.fd_type || d.fdType || d.insurance_policy_type || null,
          premium_amount: investmentAmount || d.insurance_premium_amount || null,
          premium_frequency: d.interest_frequency || d.interestFrequency || d.insurance_premium_frequency || null,
          premium_payment_term: d.insurance_premium_payment_term || null,
          premium_payment_term_type: d.insurance_premium_payment_term_type || null,
          // Persist fields used by edit modal autofill / normalizer
          renewal_date: d.insurance_renewal_date || d.insuranceRenewalDate || null,
          period: policyPeriodRaw
        },
        coverage: {
          sum_assured: d.insurance_sum_assured || null,
          // Prefer explicit policy term; fallback to policy period (years) when provided by UI.
          policy_term_years: d.insurance_policy_term_years || policyPeriodYears || null,
          // UI sends `insurance_date_of_issue`; keep compatibility with `insurance_policy_start_date`
          policy_start_date: d.insurance_policy_start_date || d.insurance_date_of_issue || d.insuranceDateOfIssue || null,
          maturity_date: d.insurance_maturity_date || null
        },
        riders: d.insurance_selected_riders ? (Array.isArray(d.insurance_selected_riders) ? d.insurance_selected_riders : [d.insurance_selected_riders]) : null,
        beneficiaries: d.insurance_beneficiaries || null,
        coverage_details: d.insurance_coverage_details || null
      }
    }

    // Misc Services Details
    if (productCategory === 'MISC') {
      const servicePrice = parseFloat(d.service_price || d.servicePrice || investmentAmount)
      productDetails.misc = {
        service_name: d.service_name || d.serviceName || null,
        service_price: servicePrice || null
      }
    }

    // Bond/NCD Details
    if (productCategory === 'BOND' || productCategory === 'NCD') {
      const parsedBondTenure = d.bond_tenure_months != null && d.bond_tenure_months !== ''
        ? Number(d.bond_tenure_months)
        : null
      const validBondTenure = parsedBondTenure != null && Number.isFinite(parsedBondTenure) && parsedBondTenure > 0
        ? parsedBondTenure
        : null
      const computedBondMaturity = validBondTenure != null
        ? computeBondMaturityDate(date, validBondTenure)
        : null
      const resolvedBondMaturity =
        computedBondMaturity || d.bond_maturity_date || d.renewalDueDate || d.renewal_due_date || null

      productDetails.bond = {
        issuer: {
          key: d.bond_issuer_key || null,
          name: d.bond_issuer_name || d.issuerCompany || d.issuer_company || null,
          type: d.bond_issuer_type || d.issuerCategory || d.issuer_category || 'Corporate'
        },
        scheme: {
          id: d.bond_scheme_id || null,
          name: d.bond_scheme_name || d.scheme_name || null,
          isin: d.bond_isin || null
        },
        instrument: {
          coupon_rate: d.bond_coupon_rate || d.roi || d.roi_percent || null,
          face_value: d.bond_face_value || null,
          issue_date: d.bond_issue_date || null,
          maturity_date: resolvedBondMaturity,
          tenure_months: validBondTenure
        },
        transaction: {
          type: d.bond_transaction_type || d.txn_type || null,
          number_of_units: d.bond_number_of_units || null,
          amount: d.bond_investment_amount || d.investment_amount || investmentAmount || null,
          date: d.bond_transaction_date || null
        },
        application: {
          number: d.bond_application_number || null
        },
        tax: {
          form_121: d.bond_form_121 || d.bond_form_15g_15h || null,
          form_15g_15h: d.bond_form_121 || d.bond_form_15g_15h || null
        }
      }
    }

    // Payment Information – build from both transaction_details and top-level flat fields so we never lose Online/Offline/Others data
    const td = d.transaction_details && typeof d.transaction_details === 'object' ? d.transaction_details : {}

    const entryMode = td.entry_mode ?? d.entry_mode ?? d.transactionType ?? null
    let channel = td.channel ?? d.transaction_channel ?? null
    if (channel == null || channel === '') {
      if (entryMode === 'Online' || d.transactionType === 'Online') {
        channel = d.transactionNumber ?? td.reference_no ?? null
      } else if (entryMode === 'Offline' || d.transactionType === 'Offline') {
        channel = 'Cheque'
      } else if (entryMode === 'Others' || d.transactionType === 'Others') {
        channel = d.othersTransactionType ?? td.notes ?? null
      }
    }

    let referenceNo = td.reference_no ?? d.transaction_reference_no ?? d.transactionNumber ?? null
    if (referenceNo == null || referenceNo === '') {
      if (entryMode === 'Online' || d.transactionType === 'Online') {
        referenceNo = d.transactionNumber ?? td.reference_no ?? null
      } else if (entryMode === 'Offline' || d.transactionType === 'Offline') {
        referenceNo = d.chequeNumber ?? td.reference_no ?? null
      }
    }
    if (referenceNo == null || referenceNo === '') {
      referenceNo = d.transactionNumber ?? null
    }

    const bankName = td.bank_name ?? d.bankName ?? d.bank_name ?? null
    const bankBranch = td.bank_branch ?? d.bankBranch ?? d.bank_branch ?? null
    const transactionDate = td.txn_date ?? td.date ?? d.txn_date ?? d.transactionDate ?? d.bond_transaction_date ?? d.chequeDate ?? d.instrumentDate ?? d.instrument_date ?? null

    let notes = td.notes ?? d.transaction_notes ?? d.notes ?? null
    if ((notes == null || notes === '') && (entryMode === 'Others' || d.transactionType === 'Others')) {
      notes = d.othersTransactionType ?? null
    }

    const instrumentType = d.instrumentType ?? d.instrument_type ?? (entryMode === 'Offline' || d.transactionType === 'Offline' ? 'Cheque' : null)
    const instrumentNo = d.instrumentNo ?? d.instrument_no ?? (entryMode === 'Offline' ? d.chequeNumber : null) ?? null
    const instrumentDate = d.instrumentDate ?? d.instrument_date ?? (entryMode === 'Offline' ? d.chequeDate : null) ?? null

    const payment = {
      instrument: {
        type: instrumentType,
        number: instrumentNo,
        date: instrumentDate,
        bank: {
          name: bankName,
          branch: bankBranch
        }
      },
      entry_mode: entryMode,
      channel: channel,
      reference_no: referenceNo,
      transaction_date: transactionDate,
      account_last4: td.account_last4 ?? d.account_last4 ?? null,
      notes: notes
    }

    // Calculations
    const calculations = {
      collection_credit: collectionCredit,
      service_income: serviceIncome,
      cc_amount: collectionCredit,
      si_amount: serviceIncome,
      total_cc: collectionCredit,
      total_si: serviceIncome,
      // Legacy aliases for backward compatibility
      cc: collectionCredit,
      si: serviceIncome
    }

    // Legacy nested structures (for backward compatibility)
    const mfDetails = productCategory === 'MF' ? {
      amc_code: d.amc_code || null,
      amc_name: d.amc_name || null,
      scheme_code: d.scheme_code || null,
      scheme_name: d.schemeName || d.scheme_name || null,
      category: d.scheme_category || null,
      sub_category: d.scheme_sub_category || null,
      plan: d.scheme_plan || null,
      option: d.scheme_option || null,
      type: d.scheme_type || null,
      is_nfo: d.scheme_is_nfo || null,
      amc_category: (d.mf_amc_category && ['MF', 'SIF', 'PMS', 'AIF', 'GIFT_CITY_FUNDS'].includes(d.mf_amc_category)) ? d.mf_amc_category : 'MF',
      min_investment: d.mf_amc_category_min_investment != null ? parseFloat(d.mf_amc_category_min_investment) : null
    } : null

    const fdDetails = productCategory === 'FD' ? {
      issuer_key: d.fd_issuer_key || null,
      issuer_name: d.fd_issuer_name || null,
      issuer_type: d.fd_issuer_type || null,
      scheme_id: d.fd_scheme_id || null,
      scheme_name: d.fd_scheme_name || null,
      is_cumulative: d.fd_is_cumulative || null,
      deposit_amount: d.fd_deposit_amount || null,
      tenure_months: (normalizeTenureUnit(d.fd_tenure_unit) === 'months')
        ? (d.fd_tenure_months || (d.fd_tenure_value != null ? Number(d.fd_tenure_value) : null) || null)
        : null,
      tenure_unit: d.fd_tenure_unit != null ? normalizeTenureUnit(d.fd_tenure_unit) : null,
      tenure_value: d.fd_tenure_value != null ? Number(d.fd_tenure_value) : null,
      payout_frequency: d.fd_payout_frequency || null,
      base_rate_pa: d.fd_base_rate_pa || null,
      senior_citizen_bonus: d.fd_senior_citizen_bonus || null,
      women_bonus: d.fd_women_bonus || null,
      renewal_bonus: d.fd_renewal_bonus || null,
      total_rate_pa: d.fd_total_rate_pa || null,
      maturity_amount: d.fd_maturity_amount || null,
      maturity_date: d.fd_maturity_date || null,
      application_number: d.fd_application_number || null,
      deposit_date: d.fd_deposit_date || null,
      tds_applicable: d.fd_tds_applicable || null,
      form_121: d.fd_form_121 || d.fd_form_15g_15h || null,
      form_15g_15h: d.fd_form_121 || d.fd_form_15g_15h || null,
      transaction_type: d.fd_transaction_type || null,
      renewal_investment_type: d.fd_renewal_investment_type || null,
      renewal_additional_amount: d.fd_renewal_additional_amount || null
    } : null

    // Build structured receipt document — nested tree + flat CC/SI attributes for reports & dashboards
    const receiptEmpCode = d.empCode || d.emp_code || req.user.emp_code || null
    const appCfgCreate = await getAppConfig()
    const approvalV2Create = !!(appCfgCreate?.feature_flags?.receipts_approval_v2)

    const receiptDoc = {
      // ============================================
      // CORE METADATA
      // ============================================
      receipt_no: receiptNo,
      date: date,
      // Approval v2: start as Draft so submit engine can run (including auto-submit below).
      status: approvalV2Create ? 'Draft' : 'Pending',
      branch: d.branch || null,
      user_id: req.user.sub,
      emp_code: receiptEmpCode,
      created_at: new Date().toISOString(),
      updated_at: null,
      is_deleted: false,
      deleted_at: null,

      // Flat CC & SI fields for reports, list queries, and filters
      collection_credit: collectionCredit,
      service_income: serviceIncome,
      cc_amount: collectionCredit,
      si_amount: serviceIncome,
      total_cc: collectionCredit,
      total_si: serviceIncome,
      cc_si_rule_id: ccSiRuleId || d.cc_si_rule_id || null,
      cc_si_rule_label: ccSiRuleLabel || d.cc_si_rule_label || null,

      // ============================================
      // STRUCTURED SECTIONS (nested tree — single source of truth)
      // ============================================
      employee: employee,
      investor: investor,
      product: product,
      transaction: transaction,
      product_details: Object.keys(productDetails).length > 0 ? productDetails : null,
      payment: payment,
      calculations: calculations
    }

    const result = await getCollection('receipts').save(receiptDoc)
    const receiptId = result._key

    // Handle file uploads if any
    let uploadedFiles = []
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        const fileData = {
          id: Date.now() + Math.random(), // Generate unique ID
          original_name: file.originalname,
          filename: file.filename,
          file_size: file.size,
          mime_type: file.mimetype,
          uploaded_by: req.user.sub,
          uploaded_at: new Date().toISOString()
        }
        uploadedFiles.push(fileData)
      }

      // Update the receipt with files
      await getCollection('receipts').update(receiptId, { files: uploadedFiles })
    }

    // Generate and store PDF in background
    try {
      // Import PDF generation function dynamically
      const pdfModule = await import('./receipt-pdf.js')
      const pdfBuffer = await pdfModule.generateReceiptPDF(receiptDoc)

      // Store PDF in database
      await getCollection('receipts').update(receiptId, {
        pdf_data: pdfBuffer.toString('base64'),
        pdf_generated_at: new Date().toISOString()
      })
    } catch (pdfError) {
      console.error('Failed to generate PDF on receipt creation:', pdfError)
      // Don't fail the receipt creation if PDF generation fails
    }

    publishEvent({
      type: 'receipt.created',
      payload: {
        receipt_id: receiptId,
        customer_id: receiptDoc.customer_id || null,
        customer_name: receiptDoc.customer_name || null,
        category: receiptDoc.category || null,
        amount: calculations?.total || calculations?.amount || null,
        branch: receiptDoc.branch || null,
        branch_code: receiptDoc.branch_code || null
      },
      actor: { id: req.user.sub, emp_code: req.user.emp_code },
      branch: receiptDoc.branch || null
    })

    let approval_warning = null
    let submittedReceipt = null
    let submittedTask = null
    if (approvalV2Create) {
      try {
        const submitResult = await engineSubmit(receiptId, req.user)
        submittedReceipt = submitResult.receipt
        submittedTask = submitResult.task
      } catch (err) {
        approval_warning = err instanceof EngineError ? (err.detail || err.message) : (err?.message || String(err))
        console.warn('[receipts] auto-submit after create failed:', approval_warning)
      }
    }

    res.status(201).json({
      id: receiptId,
      files: uploadedFiles,
      ...(submittedReceipt && { receipt: submittedReceipt }),
      ...(submittedTask && {
        approval_task: { _key: submittedTask._key, title: submittedTask.title }
      }),
      ...(approval_warning && { approval_warning })
    })
  } catch (e) {
    console.error('Insert failed:', e)

    // Clean up uploaded files if database insert fails
    if (req.files) {
      req.files.forEach(file => {
        try {
          fs.unlinkSync(file.path)
        } catch (unlinkError) {
          console.error('Failed to clean up file:', unlinkError)
        }
      })
    }

    res.status(400).json({ error: 'save_failed', detail: e.code || e.message || String(e) })
  }
})

// Helper: normalize older receipt documents to the new nested shape
function withNormalizedDetails(receipt) {
  if (!receipt) return receipt
  const normalized = { ...receipt }

  // Backfill mf_details for legacy MF receipts (from flat or product_details.mf)
  if (!normalized.mf_details && normalized.product_category === 'MF') {
    const mf = normalized.product_details?.mf
    const validMfAmc = ['MF', 'SIF', 'PMS', 'AIF', 'GIFT_CITY_FUNDS']
    const amcCat = (normalized.mf_amc_category && validMfAmc.includes(normalized.mf_amc_category)) ? normalized.mf_amc_category : (mf?.amc_category && validMfAmc.includes(mf.amc_category) ? mf.amc_category : 'MF')
    const minInv = normalized.mf_amc_category_min_investment ?? mf?.min_investment ?? null
    normalized.mf_details = {
      amc_code: normalized.amc_code ?? mf?.amc?.code ?? null,
      amc_name: normalized.amc_name ?? mf?.amc?.name ?? null,
      scheme_code: normalized.scheme_code ?? mf?.scheme?.code ?? null,
      scheme_name: normalized.scheme_name ?? mf?.scheme?.name ?? null,
      category: normalized.scheme_category ?? mf?.scheme?.category ?? null,
      sub_category: normalized.scheme_sub_category ?? mf?.scheme?.sub_category ?? null,
      plan: normalized.scheme_plan ?? mf?.scheme?.plan ?? null,
      option: normalized.scheme_option ?? null,
      type: normalized.scheme_type ?? mf?.scheme?.type ?? null,
      is_nfo: normalized.scheme_is_nfo ?? mf?.scheme?.is_nfo ?? null,
      amc_category: amcCat,
      min_investment: minInv != null ? parseFloat(minInv) : null
    }
  }

  // Backfill fd_details for legacy FD receipts
  if (!normalized.fd_details && normalized.product_category === 'FD') {
    normalized.fd_details = {
      issuer_key: normalized.fd_issuer_key || null,
      issuer_name: normalized.fd_issuer_name || null,
      issuer_type: normalized.fd_issuer_type || null,
      scheme_id: normalized.fd_scheme_id || null,
      scheme_name: normalized.fd_scheme_name || null,
      is_cumulative: normalized.fd_is_cumulative || null,
      deposit_amount: normalized.fd_deposit_amount || null,
      tenure_months: normalized.fd_tenure_months || null,
      tenure_unit: normalized.fd_tenure_unit != null ? normalizeTenureUnit(normalized.fd_tenure_unit) : null,
      tenure_value: normalized.fd_tenure_value != null ? Number(normalized.fd_tenure_value) : null,
      payout_frequency: normalized.fd_payout_frequency || null,
      base_rate_pa: normalized.fd_base_rate_pa || null,
      senior_citizen_bonus: normalized.fd_senior_citizen_bonus || null,
      women_bonus: normalized.fd_women_bonus || null,
      renewal_bonus: normalized.fd_renewal_bonus || null,
      total_rate_pa: normalized.fd_total_rate_pa || null,
      maturity_amount: normalized.fd_maturity_amount || null,
      maturity_date: normalized.fd_maturity_date || null,
      application_number: normalized.fd_application_number || null,
      deposit_date: normalized.fd_deposit_date || null,
      tds_applicable: normalized.fd_tds_applicable || null,
      form_121: normalized.fd_form_121 || normalized.fd_form_15g_15h || null,
      form_15g_15h: normalized.fd_form_121 || normalized.fd_form_15g_15h || null,
      transaction_type: normalized.fd_transaction_type || normalized.txn_type || null,
      renewal_investment_type: normalized.fd_renewal_investment_type || null,
      renewal_additional_amount: normalized.fd_renewal_additional_amount || null
    }
  }

  // Backfill flat fields from nested tree so list/export/PDF can use them (we store only nested)
  const inv = normalized.investor
  if (inv && typeof inv === 'object') {
    if (normalized.investor_id == null) normalized.investor_id = inv.id ?? null
    if (normalized.investor_name == null) normalized.investor_name = inv.name ?? null
  }
  const prod = normalized.product
  if (prod && typeof prod === 'object') {
    if (normalized.product_category == null) normalized.product_category = prod.category ?? null
  }
  const txn = normalized.transaction
  if (txn && typeof txn === 'object') {
    if (normalized.txn_type == null && txn.type != null) normalized.txn_type = txn.type
    if (normalized.investment_amount == null && txn.amount != null) normalized.investment_amount = txn.amount
  }
  if (normalized.product_details?.fd?.deposit?.amount != null && normalized.fd_deposit_amount == null) {
    normalized.fd_deposit_amount = normalized.product_details.fd.deposit.amount
  }
  const mfPd = normalized.product_details?.mf
  if (mfPd && typeof mfPd === 'object' && normalized.product_category === 'MF') {
    if (normalized.mf_amc_category == null && mfPd.amc_category != null) normalized.mf_amc_category = mfPd.amc_category
    if (normalized.mf_amc_category_min_investment == null && mfPd.min_investment != null) normalized.mf_amc_category_min_investment = mfPd.min_investment
  }

  // Flatten payment onto root so consumers (view page, list, PDF) always get entry_mode, reference_no, etc.
  const payment = normalized.payment
  if (payment && typeof payment === 'object') {
    if (normalized.entry_mode == null) normalized.entry_mode = payment.entry_mode ?? null
    if (normalized.channel == null) normalized.channel = payment.channel ?? null
    if (normalized.reference_no == null) normalized.reference_no = payment.reference_no ?? null
    const txnDate = payment.transaction_date ?? null
    if (normalized.transaction_date == null) normalized.transaction_date = txnDate
    if (normalized.txn_date == null) normalized.txn_date = txnDate
    if (normalized.notes == null) normalized.notes = payment.notes ?? null
    if (payment.instrument && typeof payment.instrument === 'object') {
      if (normalized.instrument_type == null) normalized.instrument_type = payment.instrument.type ?? null
      if (normalized.instrument_no == null) normalized.instrument_no = payment.instrument.number ?? null
      if (normalized.instrument_date == null) normalized.instrument_date = payment.instrument.date ?? null
      if (payment.instrument.bank && typeof payment.instrument.bank === 'object') {
        if (normalized.bank_name == null) normalized.bank_name = payment.instrument.bank.name ?? null
        if (normalized.bank_branch == null) normalized.bank_branch = payment.instrument.bank.branch ?? null
      }
    }
  }

  return normalized
}

// Helper: strip SI fields for non-admin responses (after normalization)
function stripSIForNonAdmin(user, receipt) {
  if (!receipt || !user || user.role === 'admin') return receipt
  const { service_income, si, ...rest } = receipt
  return rest
}

// Get recent receipts for quick picks
router.get('/recent', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '10', 10)))
    let filterConditions = ['receipt.is_deleted == false']
    const bindVars = {}

    if (req.user.role === 'employee') {
      filterConditions.push('receipt.user_id == @user_id')
      bindVars.user_id = String(req.user.sub)
    } else if (req.user.role === 'manager') {
      const userBranch = await getUserBranch(req.user.sub)
      const branchIdentifiers = await getBranchIdentifiersForFilter(userBranch)
      if (branchIdentifiers.length > 0) {
        filterConditions.push('receipt.branch IN @branchIdentifiers')
        bindVars.branchIdentifiers = branchIdentifiers
      } else if (userBranch) {
        filterConditions.push('receipt.branch == @branch')
        bindVars.branch = normalizeBranchName(userBranch) || userBranch
      }
    }

    const filterClause = filterConditions.length ? `FILTER ${filterConditions.join(' AND ')}` : ''

    const rows = await q(`
      FOR receipt IN receipts
      ${filterClause}
      SORT receipt.created_at DESC
      LIMIT ${limit}
      RETURN receipt
    `, bindVars)

    const sanitized = rows.map((r) => normalizeReceiptCategory(stripSIForNonAdmin(req.user, withNormalizedDetails(r))))
    res.json({ items: sanitized })
  } catch (error) {
    console.error('Error fetching recent receipts:', error)
    res.status(500).json({ error: 'server_error', detail: 'Failed to fetch recent receipts' })
  }
})

// Duplicate check for receipt creation
router.get('/check-duplicate', requireAuth, async (req, res) => {
  try {
    const {
      investor_id,
      product_category,
      investment_amount,
      date,
      payment_ref,
      scheme_code,
      scheme_name,
      issuer_company,
      fd_issuer_key,
      fd_scheme_id,
      bond_issuer_key,
      bond_scheme_id,
      insurance_issuer_key,
      insurance_product_id
    } = req.query

    if (!investor_id || !product_category || !investment_amount) {
      return res.status(400).json({ error: 'validation_error', detail: 'investor_id, product_category, and investment_amount are required' })
    }

    const checkDate = date || new Date().toISOString().slice(0, 10)
    const bindVars = {
      investor_id: String(investor_id),
      product_category,
      investment_amount: Number(investment_amount),
      date: checkDate
    }

    const filterConditions = [
      'receipt.is_deleted == false',
      'receipt.is_verified_non_duplicate != true',
      '((receipt.investor != null && receipt.investor.id == @investor_id) OR receipt.investor_id == @investor_id)',
      '((receipt.product != null && receipt.product.category == @product_category) OR receipt.product_category == @product_category)',
      'receipt.date == @date',
      'ABS((TO_NUMBER(receipt.transaction.amount) != null ? TO_NUMBER(receipt.transaction.amount) : (TO_NUMBER(receipt.investment_amount) != null ? TO_NUMBER(receipt.investment_amount) : (TO_NUMBER(receipt.fd_deposit_amount) || 0))) - @investment_amount) <= 1'
    ]

    if (payment_ref && String(payment_ref).trim() !== '') {
      bindVars.new_pmt_ref = String(payment_ref).trim().toLowerCase()
      filterConditions.push(`(
        LET exist_ref = LOWER(TRIM((
          (receipt.payment != null && receipt.payment.reference_no != null && receipt.payment.reference_no != "") ? receipt.payment.reference_no
          : (receipt.reference_no != null && receipt.reference_no != "") ? receipt.reference_no
          : (receipt.instrument_no != null && receipt.instrument_no != "") ? receipt.instrument_no
          : (receipt.cheque_number != null && receipt.cheque_number != "") ? receipt.cheque_number
          : (receipt.chequeNumber != null && receipt.chequeNumber != "") ? receipt.chequeNumber
          : ""
        )))
        (exist_ref == "" OR exist_ref == @new_pmt_ref)
      )`)
    }

    if (scheme_code) {
      filterConditions.push('receipt.scheme_code == @scheme_code')
      bindVars.scheme_code = scheme_code
    }
    if (scheme_name) {
      filterConditions.push('receipt.scheme_name == @scheme_name')
      bindVars.scheme_name = scheme_name
    }
    if (issuer_company) {
      filterConditions.push('receipt.issuer_company == @issuer_company')
      bindVars.issuer_company = issuer_company
    }
    if (fd_issuer_key) {
      filterConditions.push('receipt.fd_issuer_key == @fd_issuer_key')
      bindVars.fd_issuer_key = fd_issuer_key
    }
    if (fd_scheme_id) {
      filterConditions.push('receipt.fd_scheme_id == @fd_scheme_id')
      bindVars.fd_scheme_id = fd_scheme_id
    }
    if (bond_issuer_key) {
      filterConditions.push('receipt.bond_issuer_key == @bond_issuer_key')
      bindVars.bond_issuer_key = bond_issuer_key
    }
    if (bond_scheme_id) {
      filterConditions.push('receipt.bond_scheme_id == @bond_scheme_id')
      bindVars.bond_scheme_id = bond_scheme_id
    }
    if (insurance_issuer_key) {
      filterConditions.push('receipt.insurance_issuer_key == @insurance_issuer_key')
      bindVars.insurance_issuer_key = insurance_issuer_key
    }
    if (insurance_product_id) {
      filterConditions.push('receipt.insurance_product_id == @insurance_product_id')
      bindVars.insurance_product_id = insurance_product_id
    }

    const filterClause = `FILTER ${filterConditions.join(' AND ')}`

    const rows = await q(`
      FOR receipt IN receipts
      ${filterClause}
      SORT receipt.created_at DESC
      LIMIT 5
      RETURN receipt
    `, bindVars)

    res.json({ duplicate: rows.length > 0, items: rows })
  } catch (error) {
    console.error('Error checking duplicate receipt:', error)
    res.status(500).json({ error: 'server_error', detail: 'Failed to check duplicates' })
  }
})

// Get transaction summary statistics
router.get('/summary', requireAuth, async (req, res) => {
  try {
    const {
      from,
      to,
      category,
      status,
      mode,
      txn_type,
      emp_code,
      branch_code,
      search,
      includeDeleted = '0',
      date_basis
    } = req.query

    const bindVars = {}
    const filterConditions = ['receipt.is_deleted == false']

    // Date filters
    const dateExpr = effectiveDateExprAql(date_basis)
    const dateKey = normalizeDateForCompareAql(dateExpr)
    if (from) {
      filterConditions.push(`${dateKey} >= @from`)
      bindVars.from = from
    }
    if (to) {
      filterConditions.push(`${dateKey} <= @to`)
      bindVars.to = to
    }

    applyReceiptCategoryFilter(filterConditions, bindVars, category)

    // Status filter
    if (status) {
      if (status === 'Pending') {
        filterConditions.push(PENDING_RECEIPT_FILTER_AQL)
      } else {
        filterConditions.push('receipt.status == @status')
        bindVars.status = status
      }
    }

    applyMfTxnTypeOrModeFilter(filterConditions, bindVars, txn_type, mode)

    // Employee code filter
    if (emp_code) {
      filterConditions.push('(receipt.emp_code == @emp_code OR (receipt.employee != null && receipt.employee.code == @emp_code))')
      bindVars.emp_code = emp_code
    }

    // Branch code filter (admin) - match by code, name, or key
    if (branch_code) {
      const branchIdentifiers = await getBranchIdentifiersForFilter(branch_code)
      if (branchIdentifiers.length > 0) {
        filterConditions.push('receipt.branch IN @branchIdentifiers')
        bindVars.branchIdentifiers = branchIdentifiers
      } else {
        filterConditions.push('receipt.branch == @branch_code')
        bindVars.branch_code = branch_code
      }
    }

    // Search filter (investor name, ID, PAN, or receipt number)
    if (search) {
      filterConditions.push('(LIKE(receipt.receipt_no, CONCAT("%", @search, "%"), true) OR (receipt.investor != null && (LIKE(receipt.investor.name, CONCAT("%", @search, "%"), true) || LIKE(receipt.investor.id, CONCAT("%", @search, "%"), true) || LIKE(receipt.investor.pan, CONCAT("%", @search, "%"), true))) OR LIKE(receipt.investor_name, CONCAT("%", @search, "%"), true) OR LIKE(receipt.investor_id, CONCAT("%", @search, "%"), true) OR LIKE(receipt.pan, CONCAT("%", @search, "%"), true))')
      bindVars.search = search
    }

    // User access control - same scope as list and dashboard
    if (req.user.role === 'employee' && req.user.emp_code) {
      filterConditions.push('receipt.emp_code == @user_emp_code')
      bindVars.user_emp_code = req.user.emp_code
    } else if (req.user.role === 'manager') {
      const userBranch = await getUserBranch(req.user.sub)
      const branchIdentifiers = await getBranchIdentifiersForFilter(userBranch)
      if (branchIdentifiers.length > 0) {
        filterConditions.push('receipt.branch IN @branchIdentifiers')
        bindVars.branchIdentifiers = branchIdentifiers
      } else if (userBranch) {
        filterConditions.push('receipt.branch == @branch')
        bindVars.branch = normalizeBranchName(userBranch) || userBranch
      }
    } else if (req.user.role === 'branch' && req.user.branch_code) {
      const branchIdentifiers = await getBranchIdentifiersForFilter(req.user.branch_code)
      if (branchIdentifiers.length > 0) {
        filterConditions.push('receipt.branch IN @branchIdentifiers')
        bindVars.branchIdentifiers = branchIdentifiers
      } else {
        filterConditions.push('receipt.branch == @user_branch_code')
        bindVars.user_branch_code = req.user.branch_code
      }
    }

    const filterClause = filterConditions.length > 0 ? `FILTER ${filterConditions.join(' AND ')}` : ''

    // Calculate summary statistics (category and amount from nested tree first)
    const summary = await q(`
      FOR receipt IN receipts
      ${filterClause}
      LET status_val = receipt.status != null ? receipt.status : "Pending"
      LET category_raw = (receipt.product != null && receipt.product.category != null && receipt.product.category != "") ? receipt.product.category : (receipt.product_category != null && receipt.product_category != "" ? receipt.product_category : "Other")
      LET issuer_sig = LOWER(TO_STRING((receipt.product_details != null && receipt.product_details.fd != null && receipt.product_details.fd.issuer != null && receipt.product_details.fd.issuer.type != null)
        ? receipt.product_details.fd.issuer.type
        : (receipt.fd_issuer_type != null ? receipt.fd_issuer_type : "")))
      LET is_govt_issuer = (CONTAINS(issuer_sig, "govt") OR CONTAINS(issuer_sig, "government") OR CONTAINS(issuer_sig, "post office") OR CONTAINS(issuer_sig, "post-office") OR CONTAINS(issuer_sig, "postoffice"))
      LET category_upper = UPPER(TO_STRING(category_raw))
      LET category_val = (category_upper == "FD" AND is_govt_issuer) ? "GOVT_FD" : category_raw
      LET inv_amount = (TO_NUMBER(receipt.transaction.amount) || 0) != 0 ? (TO_NUMBER(receipt.transaction.amount) || 0) : (receipt.product_details != null && receipt.product_details.fd != null && receipt.product_details.fd.deposit != null && receipt.product_details.fd.deposit.amount != null) ? (TO_NUMBER(receipt.product_details.fd.deposit.amount) || 0) : (TO_NUMBER(receipt.investment_amount) || 0) != 0 ? (TO_NUMBER(receipt.investment_amount) || 0) : (TO_NUMBER(receipt.fd_deposit_amount) || 0)
      COLLECT status = status_val, category = category_val
      AGGREGATE
        total_count = LENGTH(1),
        total_investment = SUM(inv_amount),
        avg_investment = AVG(inv_amount)
      RETURN {
        status,
        category,
        count: total_count,
        total_investment,
        avg_investment
      }
    `, bindVars)

    // Calculate overall totals (amount from nested first)
    const totals = await q(`
      FOR receipt IN receipts
      ${filterClause}
      LET inv_amount = (TO_NUMBER(receipt.transaction.amount) || 0) != 0 ? (TO_NUMBER(receipt.transaction.amount) || 0) : (receipt.product_details != null && receipt.product_details.fd != null && receipt.product_details.fd.deposit != null && receipt.product_details.fd.deposit.amount != null) ? (TO_NUMBER(receipt.product_details.fd.deposit.amount) || 0) : (TO_NUMBER(receipt.investment_amount) || 0) != 0 ? (TO_NUMBER(receipt.investment_amount) || 0) : (TO_NUMBER(receipt.fd_deposit_amount) || 0)
      COLLECT WITH COUNT INTO total_count
      AGGREGATE 
        total_investment = SUM(inv_amount),
        avg_investment = AVG(inv_amount)
      RETURN {
        total_count,
        total_investment,
        avg_investment
      }
    `, bindVars)

    // Organize by status
    const statusCounts = {
      Pending: 0,
      Completed: 0,
      Failed: 0
    }

    // Organize by category
    const categoryCounts = {}
    const categoryTotals = {}

    summary.forEach(item => {
      // Status counts
      if (statusCounts.hasOwnProperty(item.status)) {
        statusCounts[item.status] += item.count
      }

      // Category counts and totals
      if (!categoryCounts[item.category]) {
        categoryCounts[item.category] = 0
        categoryTotals[item.category] = 0
      }
      categoryCounts[item.category] += item.count
      categoryTotals[item.category] += item.total_investment
    })

    const result = totals[0] || { total_count: 0, total_investment: 0, avg_investment: 0 }

    res.json({
      total_receipts: result.total_count,
      total_investment: result.total_investment || 0,
      avg_investment: result.avg_investment || 0,
      status_counts: statusCounts,
      category_counts: categoryCounts,
      category_totals: categoryTotals
    })

  } catch (error) {
    console.error('Error fetching transaction summary:', error)
    res.status(500).json({ error: 'server_error', detail: 'Failed to fetch summary statistics' })
  }
})

// Get all receipts with filtering
router.get('/', requireAuth, async (req, res) => {
  try {
    const {
      page = '1',
      size = '20',
      sort = 'created_at:desc',
      from,
      to,
      category,
      status,
      mode,
      txn_type, // Transaction type filter (Fresh, Additional, Redemption, Switch Over, etc.)
      issuer,
      emp_code,
      branch_code,
      search, // Search by investor name/ID or receipt ID
      includeDeleted = '0',
      date_basis
    } = req.query

    // sanitize page & size
    const p = Math.max(1, parseInt(page, 10) || 1)
    const s = Math.min(200, Math.max(1, parseInt(size, 10) || 20))

    // sanitize sort
    const [sortCol, sortDirRaw] = String(sort).split(':')
    const sortDir = String(sortDirRaw || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC'
    const allowedSort = new Set(['created_at', 'date', 'amount', 'receipt_no'])
    const orderBy = allowedSort.has(sortCol) ? sortCol : 'created_at'
    const effectiveAmountExpr = '((TO_NUMBER(receipt.transaction.amount) || 0) != 0 ? (TO_NUMBER(receipt.transaction.amount) || 0) : (receipt.product_details != null && receipt.product_details.fd != null && receipt.product_details.fd.deposit != null && receipt.product_details.fd.deposit.amount != null) ? (TO_NUMBER(receipt.product_details.fd.deposit.amount) || 0) : (TO_NUMBER(receipt.investment_amount) || 0) != 0 ? (TO_NUMBER(receipt.investment_amount) || 0) : (TO_NUMBER(receipt.fd_deposit_amount) || 0))'
    const dateExpr = effectiveDateExprAql(date_basis)
    const orderExpr =
      orderBy === 'amount'
        ? effectiveAmountExpr
        : (orderBy === 'date' ? dateExpr : `receipt.${orderBy}`)

    const numLimit = Math.min(200, Math.max(1, parseInt(size, 10) || 20))
    const numPage = Math.max(1, parseInt(page, 10) || 1)
    const numOffset = (numPage - 1) * numLimit

    let filterClause = ''
    let bindVars = {}
    let filterConditions = []

    // safe date filter (only if both provided and valid)
    const dateKey = normalizeDateForCompareAql(dateExpr)
    if (
      from &&
      to &&
      !isNaN(Date.parse(from)) &&
      !isNaN(Date.parse(to))
    ) {
      filterConditions.push(`${dateKey} >= @from AND ${dateKey} <= @to`)
      bindVars.from = from
      bindVars.to = to
    }

    applyReceiptCategoryFilter(filterConditions, bindVars, category)
    if (status) {
      if (status === 'Pending') {
        filterConditions.push(PENDING_RECEIPT_FILTER_AQL)
      } else {
        filterConditions.push('receipt.status == @status')
        bindVars.status = status
      }
    } else if (req.query.includePending === '0') {
      // Global "Include pending" toggle is OFF → exclude pending / null-status receipts
      // so listings stay consistent with KPIs/charts that also exclude them.
      filterConditions.push('receipt.status == "Completed"')
    }
    applyMfTxnTypeOrModeFilter(filterConditions, bindVars, txn_type, mode)
    if (issuer) {
      filterConditions.push('receipt.issuer_company LIKE @issuer')
      bindVars.issuer = `%${issuer}%`
    }

    // Branch filter (for admins) - match by branch code, name, or key
    if (branch_code && req.user.role === 'admin') {
      const branchIdentifiers = await getBranchIdentifiersForFilter(branch_code)
      if (branchIdentifiers.length > 0) {
        filterConditions.push('receipt.branch IN @branchIdentifiers')
        bindVars.branchIdentifiers = branchIdentifiers
      } else {
        filterConditions.push('receipt.branch == @branch_code')
        bindVars.branch_code = branch_code
      }
    }

    // Search filter (investor name, ID, PAN, or receipt number)
    if (search && search.trim().length > 0) {
      const searchTerm = `%${search.trim()}%`
      filterConditions.push('(receipt.receipt_no LIKE @search OR (receipt.investor != null && (receipt.investor.name LIKE @search OR receipt.investor.id LIKE @search OR receipt.investor.pan LIKE @search)) OR receipt.investor_name LIKE @search OR receipt.investor_id LIKE @search OR receipt.pan LIKE @search)')
      bindVars.search = searchTerm
    }

    if (req.user.role === 'employee') {
      filterConditions.push('receipt.user_id == @user_id')
      bindVars.user_id = String(req.user.sub)
    } else if (req.user.role === 'manager') {
      const userBranch = await getUserBranch(req.user.sub)
      const branchIdentifiers = await getBranchIdentifiersForFilter(userBranch)
      if (branchIdentifiers.length > 0) {
        filterConditions.push('receipt.branch IN @branchIdentifiers')
        bindVars.branchIdentifiers = branchIdentifiers
      } else if (userBranch) {
        filterConditions.push('receipt.branch == @branch')
        bindVars.branch = normalizeBranchName(userBranch) || userBranch
      }
    } else if (req.user.role === 'branch') {
      const userBranch = req.user.branch_code || req.user.branch
      const branchIdentifiers = await getBranchIdentifiersForFilter(userBranch)
      if (branchIdentifiers.length > 0) {
        filterConditions.push('receipt.branch IN @branchIdentifiers')
        bindVars.branchIdentifiers = branchIdentifiers
      } else if (userBranch) {
        filterConditions.push('receipt.branch == @branch')
        bindVars.branch = normalizeBranchName(userBranch) || userBranch
      }
    }

    // Optional emp filter stacks on role scoping (e.g. manager branch view + employee code).
    if (emp_code && req.user.role !== 'employee') {
      if (req.user.role === 'admin' && req.user.emp_code === emp_code) {
        filterConditions.push('(receipt.user_id == @user_id OR receipt.emp_code == @emp_code OR (receipt.employee != null && receipt.employee.code == @emp_code))')
        bindVars.user_id = String(req.user.sub)
        bindVars.emp_code = emp_code
      } else {
        filterConditions.push('(receipt.emp_code == @emp_code OR (receipt.employee != null && receipt.employee.code == @emp_code))')
        bindVars.emp_code = emp_code
      }
    }

    // only admins can include deleted
    if (!(req.user.role === 'admin' && includeDeleted === '1')) {
      filterConditions.push('receipt.is_deleted == false')
    }

    if (filterConditions.length > 0) {
      filterClause = `FILTER ${filterConditions.join(' AND ')}\n`
    }

    const query = `
      FOR receipt IN receipts
      ${filterClause}
      SORT ${orderExpr} ${sortDir}
      LIMIT ${numOffset}, ${numLimit}
      RETURN MERGE(receipt, {
        media_count: LENGTH(receipt.files || [])
      })
    `

    const countQuery = `
      FOR receipt IN receipts
      ${filterClause}
      COLLECT WITH COUNT INTO total
      RETURN total
    `

    // Create separate bindVars for count query (without limit/offset)
    const countBindVars = { ...bindVars }

    const [rows, totalResult] = await Promise.all([
      q(query, bindVars),
      q(countQuery, countBindVars)
    ])

    const total = totalResult[0] || 0

    const sanitized = rows.map((r) => normalizeReceiptCategory(stripSIForNonAdmin(req.user, withNormalizedDetails(r))))

    res.json({ page: numPage, size: numLimit, total, items: sanitized })

  } catch (err) {
    console.error('Error fetching receipts:', err)
    res.status(500).json({ error: 'server_error', detail: err.message })
  }
})

// Get receipts by employee code
router.get('/emp/:empCode', requireAuth, async (req, res) => {
  try {
    const {
      from,
      to,
      category,
      status,
      mode,
      txn_type,
      issuer,
      search, // Search by investor name/ID or receipt ID
      page = '1',
      size = '20',
      sort = 'created_at:desc',
      includeDeleted = '0'
    } = req.query

    const requestedEmpCode = req.params.empCode
    const isAdmin = req.user.role === 'admin'
    const authedEmpCode = req.user.emp_code

    // Role guard: employees can only access their own emp_code
    if (!isAdmin && requestedEmpCode !== authedEmpCode) {
      return res.status(403).json({ error: 'forbidden' })
    }

    // Paging + sorting
    const p = Math.max(1, parseInt(page, 10) || 1)
    const s = Math.min(200, Math.max(1, parseInt(size, 10) || 20))
    const [sortCol, sortDirRaw] = String(sort).split(':')
    const sortDir = String(sortDirRaw || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC'
    const allowedSort = new Set(['created_at', 'date', 'amount', 'receipt_no'])
    const orderBy = allowedSort.has(sortCol) ? sortCol : 'created_at'
    const effectiveAmountExpr = '((TO_NUMBER(receipt.transaction.amount) || 0) != 0 ? (TO_NUMBER(receipt.transaction.amount) || 0) : (receipt.product_details != null && receipt.product_details.fd != null && receipt.product_details.fd.deposit != null && receipt.product_details.fd.deposit.amount != null) ? (TO_NUMBER(receipt.product_details.fd.deposit.amount) || 0) : (TO_NUMBER(receipt.investment_amount) || 0) != 0 ? (TO_NUMBER(receipt.investment_amount) || 0) : (TO_NUMBER(receipt.fd_deposit_amount) || 0))'
    const orderExpr = orderBy === 'amount' ? effectiveAmountExpr : `receipt.${orderBy}`

    const numLimit = Math.min(200, Math.max(1, parseInt(size, 10) || 20))
    const numPage = Math.max(1, parseInt(page, 10) || 1)
    const numOffset = (numPage - 1) * numLimit

    let filterClause = ''
    let bindVars = { emp_code: requestedEmpCode }
    let filterConditions = [
      '(receipt.emp_code == @emp_code OR (receipt.employee != null && receipt.employee.code == @emp_code))'
    ]

    // Safe date filter only if both are valid
    if (
      typeof from === 'string' && typeof to === 'string' &&
      from.trim() && to.trim() &&
      !isNaN(Date.parse(from.trim())) &&
      !isNaN(Date.parse(to.trim()))
    ) {
      filterConditions.push('receipt.date >= @from AND receipt.date <= @to')
      bindVars.from = from.trim()
      bindVars.to = to.trim()
    }

    applyReceiptCategoryFilter(filterConditions, bindVars, category)

    // Status filter
    if (status) {
      if (status === 'Pending') {
        filterConditions.push(PENDING_RECEIPT_FILTER_AQL)
      } else {
        filterConditions.push('receipt.status == @status')
        bindVars.status = status
      }
    }

    applyMfTxnTypeOrModeFilter(filterConditions, bindVars, txn_type, mode)

    // Issuer filter (for issuer company)
    if (issuer) {
      filterConditions.push('receipt.issuer_company LIKE @issuer')
      bindVars.issuer = `%${issuer}%`
    }

    // Search filter (investor name, ID, PAN, or receipt number)
    if (search && search.trim().length > 0) {
      const searchTerm = `%${search.trim()}%`
      filterConditions.push('(receipt.receipt_no LIKE @search OR (receipt.investor != null && (receipt.investor.name LIKE @search OR receipt.investor.id LIKE @search OR receipt.investor.pan LIKE @search)) OR receipt.investor_name LIKE @search OR receipt.investor_id LIKE @search OR receipt.pan LIKE @search)')
      bindVars.search = searchTerm
    }

    // includeDeleted only for admins
    if (!(isAdmin && includeDeleted === '1')) {
      filterConditions.push('receipt.is_deleted == false')
    }

    filterClause = `FILTER ${filterConditions.join(' AND ')}\n`

    const query = `
      FOR receipt IN receipts
      ${filterClause}
      SORT ${orderExpr} ${sortDir}
      LIMIT ${numOffset}, ${numLimit}
      RETURN MERGE(receipt, {
        media_count: LENGTH(receipt.files || [])
      })
    `

    const countQuery = `
      FOR receipt IN receipts
      ${filterClause}
      COLLECT WITH COUNT INTO total
      RETURN total
    `

    // Create separate bindVars for count query (without limit/offset)
    const countBindVars = { ...bindVars }

    const [rows, totalResult] = await Promise.all([
      q(query, bindVars),
      q(countQuery, countBindVars)
    ])

    const total = totalResult[0] || 0

    const sanitized = rows.map((r) => normalizeReceiptCategory(stripSIForNonAdmin(req.user, withNormalizedDetails(r))))

    res.json({ page: numPage, size: numLimit, total, items: sanitized })
  } catch (err) {
    console.error('Error fetching receipts by emp_code:', err)
    res.status(500).json({ error: 'server_error', detail: err.message })
  }
})

// Get single receipt
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const id = req.params.id

    // Get receipt with media count
    const receiptRows = await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      LIMIT 1
      RETURN MERGE(receipt, {
        media_count: LENGTH(receipt.files || [])
      })
    `, { id })

    if (!receiptRows.length) return res.status(404).json({ error: 'not_found' })

    const receipt = normalizeReceiptCategory(stripSIForNonAdmin(req.user, withNormalizedDetails(receiptRows[0])))

    // Get media files if requested
    const includeMedia = req.query.include_media === 'true'
    if (includeMedia) {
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

          receipt.media_files = filesData.map(file => ({
            ...file,
            uploaded_by_name: userMap[file.uploaded_by] || 'Unknown'
          }))
        } else {
          receipt.media_files = []
        }
      } catch (parseError) {
        console.warn('Failed to parse files JSON:', parseError)
        receipt.media_files = []
      }
    }

    res.json(receipt)
  } catch (error) {
    console.error('Error fetching receipt:', error)
    res.status(500).json({ error: 'server_error', detail: error.message })
  }
})

async function isUserInReceiptBranch(receipt, user) {
  const receiptBranch = receipt?.branch
  if (!receiptBranch || !user) return false
  const userBranch = user.role === 'branch'
    ? (user.branch_code || user.branch)
    : await getUserBranch(user.sub)
  if (!userBranch) return false

  const [recIds, userIds] = await Promise.all([
    getBranchIdentifiersForFilter(receiptBranch),
    getBranchIdentifiersForFilter(userBranch)
  ])
  if (recIds.length && userIds.length) {
    const recSet = new Set(recIds.map((x) => String(x).trim().toLowerCase()))
    if (userIds.some((x) => recSet.has(String(x).trim().toLowerCase()))) return true
  }
  const normRec = String(normalizeBranchName(receiptBranch) || receiptBranch).trim().toLowerCase()
  const normUser = String(normalizeBranchName(userBranch) || userBranch).trim().toLowerCase()
  return !!(normRec && normUser && normRec === normUser)
}

async function checkReceiptEditAccess(receipt, user) {
  if (user?.role === 'admin') return { ok: true }
  const cfg = await getAppConfig().catch(() => null)
  const finalLabel = cfg?.receipt_final_status_label || 'Completed'
  const status = String(receipt?.status || 'Pending').trim()
  if (status === 'Completed' || status === finalLabel) {
    return {
      ok: false,
      httpStatus: 409,
      error: 'cannot_edit_completed',
      detail: 'Completed receipts can only be edited by an Administrator.'
    }
  }
  const sameBranch = (user?.role === 'manager' || user?.role === 'branch')
    ? await isUserInReceiptBranch(receipt, user)
    : false
  const editable = isReceiptEditable(receipt, user, { finalLabel, sameBranch })
  if (!editable) {
    return {
      ok: false,
      httpStatus: 403,
      error: 'forbidden',
      detail: 'Only admins, the receipt creator, or the branch manager can edit this receipt before it is completed.'
    }
  }
  return { ok: true }
}

// Update receipt
router.patch('/:id', requireAuth, async (req, res) => {
  const id = req.params.id
  const own = await q(`
    FOR receipt IN receipts
    FILTER receipt._key == @id
    LIMIT 1
    RETURN { id: receipt._key, user_id: receipt.user_id, emp_code: receipt.emp_code, status: receipt.status, product_category: receipt.product_category, receipt }
  `, { id })
  if (!own.length) return res.status(404).json({ error: 'not_found' })

  const currentStatus = own[0].status || 'Pending'
  // Newer receipts store category under nested `product.category` (and may not have legacy `product_category`).
  // For edit-sync logic (FD deposit amount), resolve category from either location.
  const receiptProductCategory =
    own[0].product_category ??
    (own[0].receipt && typeof own[0].receipt === 'object' ? own[0].receipt.product?.category : null) ??
    null
  const existingReceipt = own[0].receipt || {}

  // Allow admin always; before Completed, allow the creator or the branch manager/branch account.
  const editAccess = await checkReceiptEditAccess(
    { ...existingReceipt, _key: own[0].id, user_id: own[0].user_id, emp_code: own[0].emp_code, status: currentStatus },
    req.user
  )
  if (!editAccess.ok) {
    return res.status(editAccess.httpStatus).json({ error: editAccess.error, detail: editAccess.detail })
  }

  const allowed = [
    'date', 'branch', 'scheme_name', 'scheme_option', 'investment_amount', 'folio_policy_no', 'mode',
    'period_installments', 'installments_count', 'txn_type', 'from_text', 'to_text', 'units_or_amount',
    'fd_type', 'client_type', 'deposit_period_ym', 'roi_percent', 'interest_payable', 'interest_frequency',
    'instrument_type', 'instrument_no', 'instrument_date', 'bank_name', 'bank_branch', 'fdr_demat_policy',
    'renewal_due_date', 'maturity_amount', 'renewal_amount', 'issuer_company', 'issuer_category', 'product_category',
    'collection_credit', 'cc', 'service_income', 'si', // Allow manual updates to CC/SI if needed
    'switch_from_scheme_code', 'switch_from_scheme_name', 'switch_to_scheme_code', 'switch_to_scheme_name', 'switch_type', 'switch_value',
    'stp_target_scheme_name', 'stp_target_scheme_code',
    'transaction_details', 'entry_mode', 'transaction_channel', 'transaction_reference_no', 'txn_date', 'account_last4', 'transaction_notes',
    'insurance_date_of_issue', 'insurance_renewal_date', 'insurance_policy_period',
    'fd_maturity_date', 'bond_issue_date', 'bond_maturity_date', 'bond_tenure_months',
    'fd_transaction_type', // Fresh or Renewal for FD receipts
    'rejection_remark', 'rejected_at', 'rejected_by' // Rejection fields for failed transactions
  ]
  const d = req.body || {}
  const updates = {}
  for (const k of allowed) {
    if (Object.prototype.hasOwnProperty.call(d, k)) {
      // `mode` is deprecated; ignore any client-sent updates to it.
      if (k === 'mode') continue
      updates[k] = d[k]
    }
  }

  if (Object.keys(updates).length === 0) return res.status(400).json({ error: 'no_updates' })

  // Keep nested structures in sync with edited flat fields so edits are visible everywhere.
  const hasOwn = (k) => Object.prototype.hasOwnProperty.call(d, k)

  if (hasOwn('investment_amount')) {
    const numericAmount = Number(d.investment_amount)
    updates.investment_amount = Number.isFinite(numericAmount) ? numericAmount : d.investment_amount
    const currentTxn = (existingReceipt.transaction && typeof existingReceipt.transaction === 'object') ? existingReceipt.transaction : {}
    updates.transaction = {
      ...currentTxn,
      amount: Number.isFinite(numericAmount) ? numericAmount : d.investment_amount
    }

    // FD receipts: keep nested FD deposit amount in sync.
    // Main views/records typically read `product_details.fd.deposit.amount` (-> `fd_deposit_amount` via normalizer),
    // while the edit modal updates `investment_amount`.
    const catUpper = String(receiptProductCategory || '').toUpperCase()
    const isFdReceipt =
      catUpper === 'FD' ||
      catUpper === 'GOVT_FD' ||
      (existingReceipt.product_details && typeof existingReceipt.product_details === 'object' && existingReceipt.product_details.fd != null)

    if (isFdReceipt) {
      const currentProductDetails = (existingReceipt.product_details && typeof existingReceipt.product_details === 'object')
        ? existingReceipt.product_details
        : {}
      const currentFd = (currentProductDetails.fd && typeof currentProductDetails.fd === 'object')
        ? currentProductDetails.fd
        : {}
      const currentDeposit = (currentFd.deposit && typeof currentFd.deposit === 'object')
        ? currentFd.deposit
        : {}

      const fdAmount = Number.isFinite(numericAmount) ? numericAmount : d.investment_amount
      updates.product_details = {
        ...currentProductDetails,
        fd: {
          ...currentFd,
          deposit: {
            ...currentDeposit,
            amount: fdAmount
          }
        }
      }

      // Also update legacy/flat consumers if they exist.
      updates.fd_deposit_amount = fdAmount

      // Invalidate cached PDF so next download reflects edited deposit amount.
      updates.pdf_data = null
    }
    updates.amount = Number.isFinite(numericAmount) ? numericAmount : d.investment_amount
  }

  if (hasOwn('txn_type')) {
    const currentTxn = (updates.transaction && typeof updates.transaction === 'object')
      ? updates.transaction
      : ((existingReceipt.transaction && typeof existingReceipt.transaction === 'object') ? existingReceipt.transaction : {})
    updates.transaction = {
      ...currentTxn,
      type: d.txn_type ?? null
    }
  }

  if (hasOwn('stp_target_scheme_name') || hasOwn('stp_target_scheme_code')) {
    const baseTxn = (updates.transaction && typeof updates.transaction === 'object')
      ? updates.transaction
      : ((existingReceipt.transaction && typeof existingReceipt.transaction === 'object') ? existingReceipt.transaction : {})
    const stp = (baseTxn.stp && typeof baseTxn.stp === 'object') ? baseTxn.stp : {}
    updates.transaction = {
      ...baseTxn,
      stp: {
        ...stp,
        to_scheme_name: hasOwn('stp_target_scheme_name') ? (d.stp_target_scheme_name ?? null) : (stp.to_scheme_name ?? null),
        to_scheme_code: hasOwn('stp_target_scheme_code') ? (d.stp_target_scheme_code ?? null) : (stp.to_scheme_code ?? null)
      }
    }
  }

  const switchFieldTouched = [
    'switch_from_scheme_name',
    'switch_from_scheme_code',
    'switch_to_scheme_name',
    'switch_to_scheme_code',
    'switch_type',
    'switch_value'
  ].some(hasOwn)

  if (switchFieldTouched) {
    const baseTxn = (updates.transaction && typeof updates.transaction === 'object')
      ? updates.transaction
      : ((existingReceipt.transaction && typeof existingReceipt.transaction === 'object') ? existingReceipt.transaction : {})
    const sw = (baseTxn.switch_over && typeof baseTxn.switch_over === 'object') ? baseTxn.switch_over : {}
    const nextFromName = hasOwn('switch_from_scheme_name') ? (d.switch_from_scheme_name || null) : (sw.from_scheme_name ?? null)
    const nextToName = hasOwn('switch_to_scheme_name') ? (d.switch_to_scheme_name || null) : (sw.to_scheme_name ?? null)
    const fromNameChanged = hasOwn('switch_from_scheme_name') && String(nextFromName || '').trim() !== String(sw.from_scheme_name || '').trim()
    const toNameChanged = hasOwn('switch_to_scheme_name') && String(nextToName || '').trim() !== String(sw.to_scheme_name || '').trim()
    const nextFromCode = hasOwn('switch_from_scheme_code')
      ? (d.switch_from_scheme_code || null)
      : (fromNameChanged ? null : (sw.from_scheme_code ?? null))
    const nextToCode = hasOwn('switch_to_scheme_code')
      ? (d.switch_to_scheme_code || null)
      : (toNameChanged ? null : (sw.to_scheme_code ?? null))

    if (fromNameChanged && !hasOwn('switch_from_scheme_code')) updates.switch_from_scheme_code = null
    if (toNameChanged && !hasOwn('switch_to_scheme_code')) updates.switch_to_scheme_code = null

    updates.transaction = {
      ...baseTxn,
      switch_over: {
        ...sw,
        from_scheme_code: nextFromCode,
        from_scheme_name: nextFromName,
        to_scheme_code: nextToCode,
        to_scheme_name: nextToName,
        type: hasOwn('switch_type') ? (d.switch_type || null) : (sw.type ?? null),
        value: hasOwn('switch_value') ? (d.switch_value ?? null) : (sw.value ?? null)
      }
    }
  }

  if (hasOwn('scheme_name')) {
    const currentProduct = (existingReceipt.product && typeof existingReceipt.product === 'object') ? existingReceipt.product : {}
    updates.product = {
      ...currentProduct,
      name: d.scheme_name ?? null
    }
    const currentPd = (updates.product_details && typeof updates.product_details === 'object')
      ? updates.product_details
      : ((existingReceipt.product_details && typeof existingReceipt.product_details === 'object') ? existingReceipt.product_details : {})
    if (currentPd.mf && typeof currentPd.mf === 'object') {
      const currentMf = currentPd.mf || {}
      const currentScheme = (currentMf.scheme && typeof currentMf.scheme === 'object') ? currentMf.scheme : {}
      updates.product_details = {
        ...currentPd,
        mf: {
          ...currentMf,
          scheme: {
            ...currentScheme,
            name: d.scheme_name ?? null
          }
        }
      }
    }
  }

  if (hasOwn('folio_policy_no')) {
    const appVal = d.folio_policy_no || null
    updates.folio_policy_no = appVal
    updates.fd_application_number = appVal
    updates.insurance_policy_number = appVal
    updates.bond_application_number = appVal

    const currentPd = (updates.product_details && typeof updates.product_details === 'object')
      ? updates.product_details
      : ((existingReceipt.product_details && typeof existingReceipt.product_details === 'object') ? existingReceipt.product_details : {})
    if (currentPd.fd && typeof currentPd.fd === 'object') {
      const currentFd = currentPd.fd || {}
      const currentApp = (currentFd.application && typeof currentFd.application === 'object') ? currentFd.application : {}
      updates.product_details = {
        ...currentPd,
        fd: {
          ...currentFd,
          application: {
            ...currentApp,
            number: appVal
          }
        }
      }
    }
  }

  const paymentFieldTouched = [
    'entry_mode',
    'transaction_channel',
    'transaction_reference_no',
    'txn_date',
    'instrument_type',
    'instrument_no',
    'instrument_date',
    'bank_name',
    'bank_branch',
    'transaction_notes',
    'account_last4'
  ].some(hasOwn)

  if (paymentFieldTouched) {
    const currentPayment = (existingReceipt.payment && typeof existingReceipt.payment === 'object') ? existingReceipt.payment : {}
    const currentInstrument = (currentPayment.instrument && typeof currentPayment.instrument === 'object') ? currentPayment.instrument : {}
    const currentBank = (currentInstrument.bank && typeof currentInstrument.bank === 'object') ? currentInstrument.bank : {}

    updates.payment = {
      ...currentPayment,
      entry_mode: hasOwn('entry_mode') ? (d.entry_mode || null) : (currentPayment.entry_mode ?? null),
      channel: hasOwn('transaction_channel') ? (d.transaction_channel || null) : (currentPayment.channel ?? null),
      reference_no: hasOwn('transaction_reference_no') ? (d.transaction_reference_no || null) : (currentPayment.reference_no ?? null),
      transaction_date: hasOwn('txn_date') ? (d.txn_date || null) : (currentPayment.transaction_date ?? null),
      account_last4: hasOwn('account_last4') ? (d.account_last4 || null) : (currentPayment.account_last4 ?? null),
      notes: hasOwn('transaction_notes') ? (d.transaction_notes || null) : (currentPayment.notes ?? null),
      instrument: {
        ...currentInstrument,
        type: hasOwn('instrument_type') ? (d.instrument_type || null) : (currentInstrument.type ?? null),
        number: hasOwn('instrument_no') ? (d.instrument_no || null) : (currentInstrument.number ?? null),
        date: hasOwn('instrument_date') ? (d.instrument_date || null) : (currentInstrument.date ?? null),
        bank: {
          ...currentBank,
          name: hasOwn('bank_name') ? (d.bank_name || null) : (currentBank.name ?? null),
          branch: hasOwn('bank_branch') ? (d.bank_branch || null) : (currentBank.branch ?? null)
        }
      }
    }
  }

  if (hasOwn('insurance_renewal_date')) {
    // Keep legacy/common renewal field in sync for views that read renewal_due_date.
    updates.renewal_due_date = d.insurance_renewal_date || null
  }

  if (receiptProductCategory === 'INS' && (hasOwn('insurance_date_of_issue') || hasOwn('insurance_renewal_date') || hasOwn('insurance_policy_period'))) {
    const pd = { ...(existingReceipt.product_details && typeof existingReceipt.product_details === 'object' ? existingReceipt.product_details : {}) }
    const ins = { ...(pd.insurance && typeof pd.insurance === 'object' ? pd.insurance : {}) }
    const policy = { ...(ins.policy && typeof ins.policy === 'object' ? ins.policy : {}) }
    const coverage = { ...(ins.coverage && typeof ins.coverage === 'object' ? ins.coverage : {}) }
    if (hasOwn('insurance_date_of_issue')) coverage.policy_start_date = d.insurance_date_of_issue || null
    if (hasOwn('insurance_renewal_date')) policy.renewal_date = d.insurance_renewal_date || null
    if (hasOwn('insurance_policy_period')) {
      policy.period = d.insurance_policy_period || null
      const ny = Number(d.insurance_policy_period)
      if (Number.isFinite(ny) && String(d.insurance_policy_period).trim() !== '') coverage.policy_term_years = ny
    }
    pd.insurance = { ...ins, policy: { ...ins.policy, ...policy }, coverage: { ...ins.coverage, ...coverage } }
    updates.product_details = pd
  }

  if (hasOwn('fd_maturity_date')) {
    const currentFdDetails = (existingReceipt.fd_details && typeof existingReceipt.fd_details === 'object') ? existingReceipt.fd_details : {}
    updates.fd_details = {
      ...currentFdDetails,
      maturity_date: d.fd_maturity_date || null
    }
  }

  if (hasOwn('bond_issue_date') || hasOwn('bond_maturity_date')) {
    const currentBondDetails = (existingReceipt.bond_details && typeof existingReceipt.bond_details === 'object') ? existingReceipt.bond_details : {}
    updates.bond_details = {
      ...currentBondDetails,
      issue_date: hasOwn('bond_issue_date') ? (d.bond_issue_date || null) : (currentBondDetails.issue_date ?? null),
      maturity_date: hasOwn('bond_maturity_date') ? (d.bond_maturity_date || null) : (currentBondDetails.maturity_date ?? null)
    }
    if (hasOwn('bond_maturity_date')) {
      // Keep common renewal field aligned for legacy consumers.
      updates.renewal_due_date = d.bond_maturity_date || null
    }
  }

  if ((receiptProductCategory === 'BOND' || receiptProductCategory === 'NCD') && (hasOwn('bond_tenure_months') || hasOwn('date') || hasOwn('bond_maturity_date'))) {
    const basePd =
      updates.product_details && typeof updates.product_details === 'object'
        ? updates.product_details
        : (existingReceipt.product_details && typeof existingReceipt.product_details === 'object'
          ? existingReceipt.product_details
          : {})
    const bond = { ...(basePd.bond && typeof basePd.bond === 'object' ? basePd.bond : {}) }
    const instrument = { ...(bond.instrument && typeof bond.instrument === 'object' ? bond.instrument : {}) }

    if (hasOwn('bond_tenure_months')) {
      const tm = Number(d.bond_tenure_months)
      const validTm = Number.isFinite(tm) && tm > 0 ? tm : null
      instrument.tenure_months = validTm
      updates.bond_tenure_months = validTm
    }

    const effectiveReceiptDate = hasOwn('date') ? d.date : existingReceipt.date
    const effectiveTenure = instrument.tenure_months ?? existingReceipt.bond_tenure_months
    if (hasOwn('bond_maturity_date')) {
      instrument.maturity_date = d.bond_maturity_date || null
    } else if (effectiveTenure != null && Number(effectiveTenure) > 0) {
      const computedMat = computeBondMaturityDate(effectiveReceiptDate, effectiveTenure)
      if (computedMat) {
        instrument.maturity_date = computedMat
        updates.bond_maturity_date = computedMat
        updates.renewal_due_date = computedMat
        const currentBondDetails = (updates.bond_details && typeof updates.bond_details === 'object')
          ? updates.bond_details
          : ((existingReceipt.bond_details && typeof existingReceipt.bond_details === 'object') ? existingReceipt.bond_details : null)
        if (currentBondDetails) {
          updates.bond_details = { ...currentBondDetails, maturity_date: computedMat }
        }
      }
    }

    updates.product_details = { ...basePd, bond: { ...bond, instrument: { ...instrument } } }
    updates.pdf_data = null
  }

  // Dynamically recalculate Collection Credit (CC) and Service Income (SI) if relevant fields changed
  const ccSiFieldTouched = [
    'investment_amount', 'amount', 'product_category', 'scheme_name', 'txn_type', 'date',
    'switch_from_scheme_name', 'switch_from_scheme_code', 'switch_to_scheme_name', 'switch_to_scheme_code',
    'stp_target_scheme_name', 'stp_target_scheme_code'
  ].some(hasOwn)
  const explicitCC = d.collection_credit ?? d.cc_amount ?? d.cc
  const explicitSI = d.service_income ?? d.si_amount ?? d.si
  const hasExplicitCC = explicitCC !== undefined && explicitCC !== null && explicitCC !== '' && !isNaN(Number(explicitCC))
  const hasExplicitSI = explicitSI !== undefined && explicitSI !== null && explicitSI !== '' && !isNaN(Number(explicitSI))

  if (hasExplicitCC) {
    const numCC = Number(explicitCC)
    updates.collection_credit = numCC
    updates.cc_amount = numCC
    updates.total_cc = numCC + (Number(existingReceipt.additional_cc) || 0)
  }
  if (hasExplicitSI) {
    const numSI = Number(explicitSI)
    updates.service_income = numSI
    updates.si_amount = numSI
    updates.total_si = numSI + (Number(existingReceipt.additional_si) || 0)
  }

  if (ccSiFieldTouched && (!hasExplicitCC || !hasExplicitSI)) {
    try {
      const newAmt = Number(updates.investment_amount ?? updates.amount ?? d.investment_amount ?? d.amount ?? 0)
      const oldAmt = Number(existingReceipt.investment_amount ?? existingReceipt.amount ?? existingReceipt.transaction?.amount ?? 0)

      const mergedForEval = {
        ...existingReceipt,
        ...updates,
        investment_amount: newAmt > 0 ? newAmt : oldAmt,
        amount: newAmt > 0 ? newAmt : oldAmt,
        investmentAmount: newAmt > 0 ? newAmt : oldAmt,
        stp_original_amount: newAmt > 0 ? newAmt : (existingReceipt.stp_original_amount ?? null),
        stp_amount: newAmt > 0 ? newAmt : (existingReceipt.stp_amount ?? null),
        switch_value: newAmt > 0 ? newAmt : (existingReceipt.switch_value ?? null),
        switch_amount: newAmt > 0 ? newAmt : (existingReceipt.switch_amount ?? null),
        product_category: updates.product_category ?? existingReceipt.product_category ?? '',
        date: updates.date ?? existingReceipt.date ?? ''
      }
      const evaluated = await evaluateReceiptCCSI(mergedForEval)

      let calcCC = evaluated?.cc_amount != null ? Number(evaluated.cc_amount) : 0
      let calcSI = evaluated?.si_amount != null ? Number(evaluated.si_amount) : 0
      let ruleId = evaluated?.rule_id || null
      let ruleLabel = evaluated?.rule_label || null

      // Proportional fallback: ONLY when no CC/SI rule matched (don't overwrite a legitimate 0% floor result)
      const evalAmt = newAmt > 0 ? newAmt : oldAmt
      if (!ruleId && calcCC === 0 && !hasExplicitCC && oldAmt > 0 && (Number(existingReceipt.collection_credit) > 0 || Number(existingReceipt.cc_amount) > 0)) {
        const oldCC = Number(existingReceipt.collection_credit ?? existingReceipt.cc_amount ?? 0)
        const oldRatio = oldCC / oldAmt
        calcCC = Math.round((evalAmt * oldRatio) * 100) / 100
        ruleLabel = `Proportional (${(oldRatio * 100).toFixed(2)}%)`
      }
      if (!ruleId && calcSI === 0 && !hasExplicitSI && oldAmt > 0 && (Number(existingReceipt.service_income) > 0 || Number(existingReceipt.si_amount) > 0)) {
        const oldSI = Number(existingReceipt.service_income ?? existingReceipt.si_amount ?? 0)
        const oldRatio = oldSI / oldAmt
        calcSI = Math.round((evalAmt * oldRatio) * 100) / 100
      }

      if (!hasExplicitCC) {
        updates.collection_credit = calcCC
        updates.cc_amount = calcCC
        updates.total_cc = calcCC + (Number(existingReceipt.additional_cc) || 0)
      }
      if (!hasExplicitSI) {
        updates.service_income = calcSI
        updates.si_amount = calcSI
        updates.total_si = calcSI + (Number(existingReceipt.additional_si) || 0)
      }
      if (ruleId) updates.cc_si_rule_id = ruleId
      if (ruleLabel) updates.cc_si_rule_label = ruleLabel
    } catch (evalErr) {
      console.warn('Failed to re-evaluate CC/SI on patch update:', evalErr.message)
    }
  }

  // Invalidate cached PDF on any edit so the next view/download generates a fresh PDF with updated fields
  updates.pdf_data = null
  updates.pdf_generated_at = null

  await q(`
    FOR receipt IN receipts
    FILTER receipt._key == @id
    UPDATE receipt WITH @updates IN receipts
  `, { id, updates })
  res.status(204).end()
})

// ---------------------------------------------------------------------------
// Receipt approval workflow endpoints (v2, gated by feature flag).
// See services/receipt-stage-engine.js for the state machine.
// ---------------------------------------------------------------------------

async function approvalFlagOn() {
  try {
    const cfg = await getAppConfig()
    return !!(cfg?.feature_flags?.receipts_approval_v2)
  } catch { return false }
}

async function requireApprovalFlag(req, res, next) {
  if (!(await approvalFlagOn())) {
    return res.status(404).json({ error: 'not_found', detail: 'Approval workflow is disabled' })
  }
  return next()
}

function sendEngineError(res, err) {
  if (err instanceof EngineError) {
    return res.status(err.status || 400).json({ error: err.code, detail: err.detail || err.message })
  }
  console.error('[receipts/engine] unexpected error:', err)
  return res.status(500).json({ error: 'server_error', detail: err?.message || String(err) })
}

function normalizeEntryMode(v) {
  const s = String(v || '').trim().toUpperCase()
  return s || null
}

function entryModeMatches(receipt, filter) {
  if (filter === 'all') return true
  const mode = normalizeEntryMode(receipt?.payment?.entry_mode)
  if (filter === 'non_online_only') return mode === 'OFFLINE' || mode === 'OTHERS'
  if (filter === 'online_only') return mode === 'ONLINE'
  return true
}

async function loadIntakeStageTeamIds(cfg) {
  const ids = new Set()
  if (cfg?.receipt_intake_team_id) ids.add(String(cfg.receipt_intake_team_id))
  if (cfg?.receipt_intake_non_online_team_id) ids.add(String(cfg.receipt_intake_non_online_team_id))
  const map = (cfg?.receipt_intake_teams_by_category && typeof cfg.receipt_intake_teams_by_category === 'object')
    ? cfg.receipt_intake_teams_by_category
    : {}
  for (const v of Object.values(map)) {
    if (v != null && String(v).trim() !== '') ids.add(String(v))
  }
  return ids
}

// POST /api/receipts/:id/submit — creator (or admin) submits a Draft/Needs Changes receipt to the intake team.
router.post('/:id/submit', requireAuth, requireApprovalFlag, async (req, res) => {
  try {
    const { attachment_ids } = req.body || {}
    const result = await engineSubmit(req.params.id, req.user, { attachmentIds: attachment_ids })
    res.json({ receipt: result.receipt, task: { _key: result.task._key, title: result.task.title } })
  } catch (err) { sendEngineError(res, err) }
})

// POST /api/receipts/:id/route — current team member approves and picks the next team.
router.post('/:id/route', requireAuth, requireApprovalFlag, async (req, res) => {
  try {
    const { next_team_id, comment, attachment_ids } = req.body || {}
    if (!next_team_id) return res.status(400).json({ error: 'validation_error', detail: 'next_team_id required' })
    const result = await engineRouteToTeam(req.params.id, req.user, next_team_id, comment, { attachmentIds: attachment_ids })
    res.json({ receipt: result.receipt, task: { _key: result.task._key, title: result.task.title } })
  } catch (err) { sendEngineError(res, err) }
})

// POST /api/receipts/:id/complete — current team member approves & completes the receipt.
router.post('/:id/complete', requireAuth, requireApprovalFlag, async (req, res) => {
  try {
    const { comment, attachment_ids } = req.body || {}
    const result = await engineCompleteReceipt(req.params.id, req.user, comment, { attachmentIds: attachment_ids })
    res.json({ receipt: result.receipt })
  } catch (err) { sendEngineError(res, err) }
})

// POST /api/receipts/:id/reject — current team member rejects back to creator; comment required.
router.post('/:id/reject', requireAuth, requireApprovalFlag, async (req, res) => {
  try {
    const { comment, attachment_ids } = req.body || {}
    const result = await engineRejectToCreator(req.params.id, req.user, comment, { attachmentIds: attachment_ids })
    res.json({ receipt: result.receipt })
  } catch (err) { sendEngineError(res, err) }
})

// GET /api/receipts/:id/history — full approval trail (always available once flag is on).
router.get('/:id/history', requireAuth, requireApprovalFlag, async (req, res) => {
  try {
    const history = await engineGetHistory(req.params.id)
    res.json(history)
  } catch (err) { sendEngineError(res, err) }
})

// POST /api/receipts/approvals/migrate-intake
//
// Server-side migration helper for new intake routing rules.
// - Draft/Needs Changes: submit() (starts new cycle + creates intake task)
// - In-flight intake-stage only: adminOverride(nextTeamId=resolved intake team)
router.post('/approvals/migrate-intake', requireAuth, requireRole('admin', 'manager'), requireApprovalFlag, async (req, res) => {
  try {
    const body = req.body || {}
    const dryRun = body.dry_run !== false
    const filterEntryMode = body.filter_entry_mode || 'all'
    const includeDraft = body.include_draft !== false
    const includeNeedsChanges = body.include_needs_changes !== false
    const includeInFlightIntakeStage = body.include_in_flight_intake_stage !== false
    const reason = String(body.reason || '').trim()
    const limit = Math.min(200, Math.max(1, parseInt(body.limit ?? '200', 10) || 200))

    if (!dryRun && !reason) {
      return res.status(400).json({ error: 'validation_error', detail: 'reason is required when dry_run=false' })
    }

    const cfg = await getAppConfig()
    const intakeStageIds = await loadIntakeStageTeamIds(cfg)
    const includeStatuses = []
    if (includeDraft) includeStatuses.push('Draft')
    if (includeNeedsChanges) includeStatuses.push('Needs Changes')

    // Candidate query: optionally includes in-flight intake-stage receipts.
    const candidates = await q(`
      LET base = (
        FOR r IN receipts
          FILTER r.is_deleted != true
          FILTER (
            (${includeStatuses.length ? 'r.status IN @terminalStatuses' : 'false'})
            OR (${includeInFlightIntakeStage ? 'r.current_team_id != null && r.current_team_id != "" && r.current_team_id IN @intakeStageIds' : 'false'})
          )
          SORT r.created_at ASC
          LIMIT @limit
          RETURN r
      )
      RETURN base
    `, {
      terminalStatuses: includeStatuses,
      intakeStageIds: [...intakeStageIds],
      limit
    })

    const list = Array.isArray(candidates?.[0]) ? candidates[0] : []
    const filtered = list.filter((r) => entryModeMatches(r, filterEntryMode))

    const preview = []
    let processed = 0
    let moved = 0
    let skipped = 0
    const errors = []

    for (const r of filtered) {
      processed++
      const id = r._key
      const isInFlight = r.current_team_id != null && String(r.current_team_id).trim() !== ''
      const isTerminal = r.status === 'Draft' || r.status === 'Needs Changes'
      let target = null
      try {
        const resolved = await engineResolveIntakeTeam(r)
        target = resolved?.team?._key || null
      } catch (err) {
        errors.push({ id, code: err?.code, detail: err?.detail || err?.message || String(err) })
        continue
      }

      const action =
        isTerminal ? 'submit'
          : (includeInFlightIntakeStage && isInFlight ? 'override_to_intake' : 'skip')

      preview.push({
        id,
        status: r.status,
        entry_mode: r?.payment?.entry_mode ?? null,
        current_team_id: r.current_team_id ?? null,
        target_team_id: target,
        action
      })

      if (dryRun) continue

      try {
        if (action === 'submit') {
          await engineSubmit(id, req.user)
          moved++
        } else if (action === 'override_to_intake') {
          if (target && String(target) !== String(r.current_team_id)) {
            await engineAdminOverride(id, req.user, { nextTeamId: target, comment: reason })
            moved++
          } else {
            skipped++
          }
        } else {
          skipped++
        }
      } catch (err) {
        errors.push({ id, code: err?.code, detail: err?.detail || err?.message || String(err) })
      }
    }

    return res.json({
      dry_run: dryRun,
      filter_entry_mode: filterEntryMode,
      limit,
      counts: {
        candidates: list.length,
        filtered: filtered.length,
        processed,
        moved,
        skipped,
        errors: errors.length
      },
      preview: preview.slice(0, 100),
      errors: errors.slice(0, 50)
    })
  } catch (err) { sendEngineError(res, err) }
})

// Admin receipt-status override.
//
// When the v2 approval workflow is enabled, this endpoint is a thin wrapper
// around `engine.adminOverride` and requires an `x-admin-reason` header for
// audit. It accepts either the modern shape
// ({ next_team_id?, complete?, reject?, comment? }) or a legacy
// { status: 'Completed' | 'Cancelled' | 'Failed' | 'Pending' } body:
//
//   Completed          -> engine.adminOverride({ complete: true })
//   Cancelled | Failed -> engine.adminOverride({ reject: true })
//   Pending            -> engine.adminOverride({ /* re-submit to intake */ }) via submit path
//
// When the flag is OFF we keep the legacy direct-status write for
// backwards compatibility with older clients.
router.patch('/:id/status', requireAuth, async (req, res) => {
  try {
    const id = req.params.id
    const body = req.body || {}

    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'forbidden', detail: 'Only admin users can update receipt status' })
    }

    const receiptRows = await q(`
      FOR receipt IN receipts FILTER receipt._key == @id LIMIT 1
      RETURN { id: receipt._key, user_id: receipt.user_id, status: receipt.status }
    `, { id })
    if (!receiptRows.length) return res.status(404).json({ error: 'not_found' })

    if (await approvalFlagOn()) {
      const reason = req.header('x-admin-reason') || body.admin_reason
      if (!reason || !String(reason).trim()) {
        return res.status(400).json({ error: 'comment_required', detail: 'x-admin-reason header (or admin_reason body field) is required for admin override' })
      }

      const override = {
        nextTeamId: body.next_team_id || null,
        complete: !!body.complete,
        reject: !!body.reject,
        comment: body.comment || reason,
        attachmentIds: body.attachment_ids
      }

      if (body.status) {
        const valid = ['Pending', 'Completed', 'Cancelled', 'Failed']
        if (!valid.includes(body.status)) {
          return res.status(400).json({ error: 'invalid_status', detail: `status must be one of: ${valid.join(', ')}` })
        }
        if (body.status === 'Completed') override.complete = true
        else if (body.status === 'Cancelled' || body.status === 'Failed') override.reject = true
        else if (body.status === 'Pending') {
          // Re-submit: putting the receipt back in flight from a terminal state.
          try {
            const result = await engineSubmit(id, req.user)
            return res.json({ message: 'Admin re-submitted receipt', receipt_id: id, receipt: result.receipt })
          } catch (err) { return sendEngineError(res, err) }
        }
      }

      try {
        const result = await engineAdminOverride(id, req.user, override)
        return res.json({
          message: 'Admin override applied',
          receipt_id: id,
          new_status: result.receipt?.status,
          receipt: result.receipt,
          reason
        })
      } catch (err) { return sendEngineError(res, err) }
    }

    // Legacy path (flag off).
    const { status } = body
    if (!status) return res.status(400).json({ error: 'missing_status', detail: 'Status is required' })
    const validStatuses = ['Pending', 'Completed', 'Cancelled', 'Failed']
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'invalid_status', detail: `Status must be one of: ${validStatuses.join(', ')}` })
    }

    await q(`
      FOR receipt IN receipts FILTER receipt._key == @id
      UPDATE receipt WITH {
        status: @status,
        status_updated_at: DATE_ISO8601(DATE_NOW()),
        status_updated_by: @user_id
      } IN receipts
    `, { id, status, user_id: req.user.sub })

    res.status(200).json({
      message: 'Status updated successfully',
      receipt_id: id,
      new_status: status
    })

  } catch (error) {
    console.error('Error updating receipt status:', error)
    res.status(500).json({ error: 'server_error', detail: error.message })
  }
})

// Update receipt details (supports PUT and PATCH)
const updateReceiptHandler = async (req, res) => {
  try {
    const id = req.params.id
    const d = req.body || {}

    const rows = await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      LIMIT 1
      RETURN receipt
    `, { id })

    if (!rows.length) {
      return res.status(404).json({ error: 'not_found', detail: 'Receipt not found' })
    }

    const receipt = rows[0]

    // Check permissions / state: admin always; before Completed, creator or branch manager/branch account.
    const editAccess = await checkReceiptEditAccess(receipt, req.user)
    if (!editAccess.ok) {
      return res.status(editAccess.httpStatus).json({
        error: editAccess.error,
        detail: editAccess.detail
      })
    }

    const productCategory = d.product_category || d.productCategory || receipt.product_category || receipt.productCategory

    // Calculate CC and SI monetary values if amount or fields changed
    let collectionCredit = d.collection_credit ?? d.cc_amount ?? d.cc ?? receipt.collection_credit ?? receipt.cc_amount ?? 0
    let serviceIncome = d.service_income ?? d.si_amount ?? d.si ?? receipt.service_income ?? receipt.si_amount ?? 0
    let ccSiRuleId = receipt.cc_si_rule_id || null
    let ccSiRuleLabel = receipt.cc_si_rule_label || null

    const explicitCC = d.collection_credit ?? d.cc_amount ?? d.cc
    const explicitSI = d.service_income ?? d.si_amount ?? d.si
    const hasExplicitCC = explicitCC !== undefined && explicitCC !== null && explicitCC !== '' && !isNaN(Number(explicitCC))
    const hasExplicitSI = explicitSI !== undefined && explicitSI !== null && explicitSI !== '' && !isNaN(Number(explicitSI))

    const updateInvAmount = parseFloat(d.investmentAmount || d.investment_amount || d.amount || d.fd_deposit_amount || d.bond_investment_amount || d.bondInvestmentAmount || d.service_price || d.servicePrice || receipt.investment_amount || receipt.amount || receipt.bond_investment_amount || receipt.product_details?.bond?.transaction?.amount || 0)

    const mergedForEval = {
      ...receipt,
      ...d,
      product_category: productCategory,
      investment_amount: updateInvAmount,
      txn_type: d.txn_type || d.txnType || d.bond_transaction_type || d.fd_transaction_type || d.transaction_type || d.transactionType || receipt.txn_type || receipt.transaction_type || 'LUMPSUM',
      date: d.date || receipt.date
    }

    if (!hasExplicitCC || !hasExplicitSI) {
      try {
        const evaluated = await evaluateReceiptCCSI(mergedForEval)
        if (evaluated && evaluated.rule_id) {
          if (!hasExplicitCC) collectionCredit = evaluated.cc_amount
          if (!hasExplicitSI) serviceIncome = evaluated.si_amount
          ccSiRuleId = evaluated.rule_id
          ccSiRuleLabel = evaluated.rule_label
        }
      } catch (evalErr) {
        console.warn('Failed to evaluate CC SI rules on edit:', evalErr.message)
      }

      // Scheme-level fallback for updates ONLY when no CC/SI rule matched
      if (!ccSiRuleId && updateInvAmount > 0 && collectionCredit === 0 && serviceIncome === 0) {
        try {
          if ((productCategory === 'BOND' || productCategory === 'NCD')) {
            const issuerKey = d.bond_issuer_key || d.issuer_key || receipt.bond_issuer_key || receipt.product_details?.bond?.issuer?.key
            const schemeId = d.bond_scheme_id || d.scheme_id || receipt.bond_scheme_id || receipt.product_details?.bond?.product?.id
            const schemeName = d.bond_scheme_name || d.scheme_name || d.schemeName || receipt.bond_scheme_name || receipt.product_details?.bond?.product?.name
            let issuers = []
            if (issuerKey) {
              issuers = await q(`FOR issuer IN ncd_bond_issuers FILTER issuer._key == @issuer_key LIMIT 1 RETURN issuer`, { issuer_key: issuerKey })
            } else {
              issuers = await q(`FOR issuer IN ncd_bond_issuers FILTER (issuer.schemes != null AND (issuer.schemes[*].scheme_id ANY == @scheme_id OR issuer.schemes[*].scheme_name ANY == @scheme_name)) LIMIT 1 RETURN issuer`, { scheme_id: schemeId || '', scheme_name: schemeName || '' })
            }
            if (issuers.length > 0) {
              const scheme = (issuers[0].schemes || []).find(s => (schemeId && String(s.scheme_id) === String(schemeId)) || (schemeName && (s.scheme_name === schemeName || s.description_short === schemeName)))
              if (scheme) {
                const ccPercent = parseFloat(scheme.cc || 0)
                const siPercent = parseFloat(scheme.si || 0)
                if (!Number.isNaN(ccPercent) && ccPercent !== 0) collectionCredit = Math.round(((ccPercent / 100) * updateInvAmount) * 100) / 100
                if (!Number.isNaN(siPercent) && siPercent !== 0) serviceIncome = Math.round(((siPercent / 100) * updateInvAmount) * 100) / 100
                if (ccPercent > 0 || siPercent > 0) ccSiRuleLabel = `Bond Scheme: ${scheme.scheme_name || scheme.scheme_id} (${ccPercent}% CC, ${siPercent}% SI)`
              }
            }
          }
        } catch (schemeErr) {
          console.warn('Failed to evaluate scheme CC/SI fallback on edit:', schemeErr.message)
        }
      }
    }

    const updates = {
      ...d,
      updated_at: new Date().toISOString(),
      updated_by: req.user.sub || req.user.id,
      collection_credit: collectionCredit,
      service_income: serviceIncome,
      cc_amount: collectionCredit,
      si_amount: serviceIncome,
      total_cc: Number(collectionCredit) + (Number(receipt.additional_cc) || 0),
      total_si: Number(serviceIncome) + (Number(receipt.additional_si) || 0),
      cc_si_rule_id: ccSiRuleId,
      cc_si_rule_label: ccSiRuleLabel,
      pdf_data: null,
      pdf_generated_at: null
    }

    if (String(productCategory || '').toUpperCase() === 'BOND' || String(productCategory || '').toUpperCase() === 'NCD') {
      const effectiveReceiptDate = d.date || receipt.date
      const rawTenure = d.bond_tenure_months !== undefined
        ? d.bond_tenure_months
        : (receipt.product_details?.bond?.instrument?.tenure_months ?? receipt.bond_tenure_months)
      const parsedTenure = rawTenure != null && rawTenure !== '' ? Number(rawTenure) : null
      const validTenure = parsedTenure != null && Number.isFinite(parsedTenure) && parsedTenure > 0 ? parsedTenure : null
      const computedMat = validTenure != null ? computeBondMaturityDate(effectiveReceiptDate, validTenure) : null
      const maturityToSet = d.bond_maturity_date && d.bond_tenure_months === undefined && d.date === undefined
        ? d.bond_maturity_date
        : (computedMat || d.bond_maturity_date || receipt.product_details?.bond?.instrument?.maturity_date || receipt.bond_maturity_date || null)

      const basePd = (updates.product_details && typeof updates.product_details === 'object')
        ? updates.product_details
        : ((receipt.product_details && typeof receipt.product_details === 'object') ? receipt.product_details : {})
      const bond = { ...(basePd.bond && typeof basePd.bond === 'object' ? basePd.bond : {}) }
      const instrument = { ...(bond.instrument && typeof bond.instrument === 'object' ? bond.instrument : {}) }
      if (d.bond_tenure_months !== undefined) {
        instrument.tenure_months = validTenure
        updates.bond_tenure_months = validTenure
      }
      if (maturityToSet) {
        instrument.maturity_date = maturityToSet
        updates.bond_maturity_date = maturityToSet
        updates.renewal_due_date = maturityToSet
        if (receipt.bond_details && typeof receipt.bond_details === 'object') {
          updates.bond_details = { ...receipt.bond_details, ...(updates.bond_details || {}), maturity_date: maturityToSet }
        }
      }
      updates.product_details = { ...basePd, bond: { ...bond, instrument } }
    }

    const updateRows = await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      UPDATE receipt WITH @updates IN receipts
      RETURN NEW
    `, { id, updates })

    res.status(200).json({
      message: 'Receipt updated successfully',
      receipt: updateRows[0]
    })
  } catch (error) {
    console.error('Error updating receipt:', error)
    res.status(500).json({ error: 'server_error', detail: error.message })
  }
}

router.put('/:id', requireAuth, updateReceiptHandler)

// Admin-only toggle for verifying duplicate transactions as legitimate non-duplicates
router.patch('/:id/verify-duplicate', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const id = req.params.id
    const { verified = true } = req.body || {}
    const isVerified = Boolean(verified)

    const updateDoc = isVerified
      ? {
          is_verified_non_duplicate: true,
          verified_non_duplicate_by: req.user?.name || req.user?.email || 'Admin',
          verified_non_duplicate_at: new Date().toISOString()
        }
      : {
          is_verified_non_duplicate: false,
          verified_non_duplicate_by: null,
          verified_non_duplicate_at: null
        }

    const rows = await q(`
      UPDATE { _key: @id }
      WITH @updateDoc
      IN receipts
      RETURN NEW
    `, { id, updateDoc })

    if (!rows.length) {
      return res.status(404).json({ error: 'not_found', detail: 'Receipt not found' })
    }

    res.json({
      success: true,
      id,
      is_verified_non_duplicate: rows[0].is_verified_non_duplicate,
      verified_by: rows[0].verified_non_duplicate_by,
      verified_at: rows[0].verified_non_duplicate_at
    })
  } catch (error) {
    console.error('Error verifying duplicate receipt:', error)
    res.status(500).json({ error: 'server_error', detail: error.message })
  }
})

// Add, update, or remove additional CC/SI bonus on a receipt
router.put('/:id/bonus', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const id = req.params.id
    const { additional_cc = 0, additional_si = 0 } = req.body || {}

    const addCC = Math.max(0, Number(additional_cc) || 0)
    const addSI = Math.max(0, Number(additional_si) || 0)

    if (Number(additional_cc) < 0 || Number(additional_si) < 0) {
      return res.status(400).json({
        error: 'invalid_bonus',
        detail: 'Bonus amounts cannot be negative.'
      })
    }

    // Load current receipt
    const rows = await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      LIMIT 1
      RETURN receipt
    `, { id })

    if (!rows.length) {
      return res.status(404).json({ error: 'not_found', detail: 'Receipt not found' })
    }

    const receipt = rows[0]
    const existingCC = Number(receipt.additional_cc) || 0
    const existingSI = Number(receipt.additional_si) || 0

    // Derive base CC/SI amounts safely (excluding any existing additional bonus)
    let baseCC = 0
    if (typeof receipt.cc_amount === 'number' && Number.isFinite(receipt.cc_amount)) {
      baseCC = Number(receipt.cc_amount)
    } else if (typeof receipt.total_cc === 'number' && Number.isFinite(receipt.total_cc)) {
      baseCC = Math.max(0, Number(receipt.total_cc) - existingCC)
    } else if (receipt.collection_credit != null || receipt.cc != null) {
      baseCC = Number(receipt.collection_credit || receipt.cc || 0)
    } else if (receipt.calculations && (receipt.calculations.collection_credit != null || receipt.calculations.cc != null)) {
      baseCC = Number(receipt.calculations.collection_credit || receipt.calculations.cc || 0)
    }

    let baseSI = 0
    if (typeof receipt.si_amount === 'number' && Number.isFinite(receipt.si_amount)) {
      baseSI = Number(receipt.si_amount)
    } else if (typeof receipt.total_si === 'number' && Number.isFinite(receipt.total_si)) {
      baseSI = Math.max(0, Number(receipt.total_si) - existingSI)
    } else if (receipt.service_income != null || receipt.si != null) {
      baseSI = Number(receipt.service_income || receipt.si || 0)
    } else if (receipt.calculations && (receipt.calculations.service_income != null || receipt.calculations.si != null)) {
      baseSI = Number(receipt.calculations.service_income || receipt.calculations.si || 0)
    }

    const updates = {
      additional_cc: addCC,
      additional_si: addSI,
      cc_amount: baseCC,
      si_amount: baseSI,
      total_cc: baseCC + addCC,
      total_si: baseSI + addSI,
      updated_at: new Date().toISOString(),
      pdf_data: null,
      pdf_generated_at: null
    }

    await q(`
      FOR receipt IN receipts
      FILTER receipt._key == @id
      UPDATE receipt WITH @updates IN receipts
      RETURN NEW
    `, { id, updates })

    res.status(200).json({
      message: 'Bonus updated successfully',
      receipt_id: id,
      additional_cc: addCC,
      additional_si: addSI,
      total_cc: baseCC + addCC,
      total_si: baseSI + addSI
    })
  } catch (error) {
    console.error('Error updating receipt bonus:', error)
    res.status(500).json({ error: 'server_error', detail: error.message })
  }
})

// Soft delete receipt
router.delete('/:id', requireAuth, async (req, res) => {
  const id = req.params.id
  const { reason = null } = req.body || {}
  const rows = await q(`
    FOR receipt IN receipts
    FILTER receipt._key == @id
    LIMIT 1
    RETURN { id: receipt._key, user_id: receipt.user_id, status: receipt.status }
  `, { id })
  if (!rows.length) return res.status(404).json({ error: 'not_found' })
  if (rows[0].status === 'Completed') {
    return res.status(409).json({
      error: 'cannot_delete_completed',
      detail: 'Completed receipts cannot be deleted.'
    })
  }

  await q(`
    FOR receipt IN receipts
    FILTER receipt._key == @id
    UPDATE receipt WITH {
      is_deleted: true,
      deleted_at: DATE_NOW(),
      deleted_by: @deleted_by,
      delete_reason: @reason
    } IN receipts
  `, { id, deleted_by: req.user.sub, reason })
  res.status(204).end()
})

// Restore receipt (admin only)
router.post('/:id/restore', requireAuth, requireRole('admin'), async (req, res) => {
  const id = req.params.id
  await q(`
    FOR receipt IN receipts
    FILTER receipt._key == @id
    UPDATE receipt WITH {
      is_deleted: false,
      deleted_at: null,
      deleted_by: null,
      delete_reason: null
    } IN receipts
  `, { id })
  res.status(204).end()
})

export default router
