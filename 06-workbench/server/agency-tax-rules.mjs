// 年度入口重放各月业务；原有税费函数仍从此模块导出。
import { hash, stable, requireValue } from './offline-material-adapters.mjs';
import { TAX_SOURCES, OBLIGATION_IDS, agencyRuleCatalogDigest } from './agency-rule-catalog.mjs';
import { AGENCY_TAX_RULE_VERSION } from './agency-tax-calculations.mjs';
export * from './agency-tax-calculations.mjs';

/** 年度 API 按实际经营起月至 12 月的逐月原始期间覆盖重放，历史与期初仍由原生规则核验。 */
export async function calculateAgencyAnnualAdjustments({ document }) {
  requireValue(document?.scope?.period?.endsWith('-12') && Array.isArray(document.records), 'agency_annual_input_invalid');
  const { replayAgencyFinancials } = await import('./agency-business-rules.mjs');
  const { accounting, tax, periodCalculations, yearEndAdjustments } = replayAgencyFinancials(document, { annual: true });
  return { version: AGENCY_TAX_RULE_VERSION, scope: document.scope, year: document.scope.period.slice(0, 4), status: accounting.yearCoverageVerified && !tax.issues.length ? 'annual_calculation_draft' : 'incomplete', accounting, periodCalculations, yearEndAdjustments, obligations: tax.obligations, adjustments: tax.taxableProfitWorkpaper, issues: [...accounting.issues, ...tax.issues], nextYearCarryState: { balanceAmounts: accounting.reportDraftInputs.amounts, sourceVouchers: [...accounting.historicalVouchers, ...accounting.vouchers].map(v => ({ sourceVoucherId: v.sourceVoucherId, contentDigest: v.contentDigest, period: v.period })), losses: tax.taxableProfitWorkpaper.losses, inventory: accounting.inventory, workInProgress: accounting.workInProgress, contracts: accounting.contractState, vatCredit: tax.obligations.find(o => o.obligationId === 'vat')?.closingCredit ?? null, eligibility: 'next_year_policy_and_opening_ledger_verification_required' }, accountantApproval: 'pending', submittable: false, periodComplete: false };
}

export const agencyTaxRuleDigest = () => hash(stable({ version: AGENCY_TAX_RULE_VERSION, sources: TAX_SOURCES, obligationIds: OBLIGATION_IDS,catalogDigest:agencyRuleCatalogDigest() }));
