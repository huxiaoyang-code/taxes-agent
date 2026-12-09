// MCP 工具发现需要的具名合同，由原模块持有 schema 与调用上下文。
export { MATERIAL_PROPERTIES, MATERIAL_CHOICE, FINANCE_RULES_INPUT_SCHEMA } from './direct-finance-contracts.mjs';
export { FINANCE_SUMMARY_INPUT_SCHEMA } from './finance-summary-contracts.mjs';
export { CALCULATION_SCHEMA } from './finance-calculation.mjs';
export { PREBOOK_TOOL_SCHEMA } from './finance-prebook-contracts.mjs';
export { FINANCE_PERIOD_REVIEW_SCHEMA } from './finance-period-review-contracts.mjs';
export { BUSINESS_MEMORY_SCHEMAS } from './business-memory-contracts.mjs';
export { BUSINESS_BASELINE_SCHEMAS } from './business-baseline-contracts.mjs';
export { VAT_HANDOFF_SCHEMA } from './vat-period-handoff-contract.mjs';
export { VAT_PLANNING_SCHEMA } from './vat-planning-contracts.mjs';
export { VOUCHER_CORRECTION_SCHEMA } from './voucher-correction-contract.mjs';
export { REPORT_TRACE_SCHEMA } from './report-trace-contract.mjs';
export { BUSINESS_EVIDENCE_SCHEMA } from './business-evidence.mjs';
export { annotateFinanceCall, hasDomainManagedSources } from './finance-call-chain.mjs';
