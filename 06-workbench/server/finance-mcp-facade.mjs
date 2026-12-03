// finance-mcp 调用工作台的唯一源码入口。信封校验可单独冷启动。
import { canRunBuiltinImport } from './finance-builtin-imports.mjs';
export { canRunBuiltinImport };
export { assertImportArgumentsMatchOwner } from './finance-builtin-imports.mjs';
export { readLegacyPathTexts } from './legacy-read-plan.mjs';
export {
  TRANSPORT_VERSION, MODEL_ENVELOPE_VERSION, MODEL_ADAPTER_VERSION,
  OPERATION_CATEGORIES, ENVELOPE_SCOPES, ACCOUNT_SET_ID_SOURCES, CANONICAL_QUERY_NODES,
  TRANSPORT_FAILURES, transportFailure, classifyTransportFailure, createModelEnvelopeValidator,
  validateModelEnvelope, isModelEnvelope, parseModelEnvelope,
} from './finance-model-envelope.mjs';
export { PAGE_LIMIT, matchesRequestedQuery, isBuiltinLedgerQuery } from './query-view-contract.mjs';
export { assertWorkbenchFile, checkWorkbenchBinding } from './workbench-endpoint-binding.mjs';
export { readWorkspaceDatabaseBinding, verifyWorkspaceDatabasePath } from './workspace-database-identity.mjs';
export { selectBuiltinWriteWorkspace } from './workbench-database-handle.mjs';

// 旧信封入口也经本门面加载。按需取得目录和恢复合同，保持独立校验的冷启动行为。
export function loadFinanceMcpCatalog() {
  return import('./finance-mcp-catalog.mjs');
}

export function loadFinanceMcpService() {
  return import('./finance-mcp-service.mjs');
}

// 仅在内置目录调用时加载，工具发现和目录生成均无需初始化默认账库。
export async function callBuiltinFinanceQueryCatalog(args, options) {
  const { callBuiltinFinanceQueryCatalog } = await import('./finance-builtin-query-catalog.mjs');
  return callBuiltinFinanceQueryCatalog(args, options);
}

export async function callBuiltinFinanceContext(name, args, options) {
  const { callBuiltinFinanceContext } = await import('./finance-builtin-context.mjs');
  return callBuiltinFinanceContext(name, args, options);
}

export async function callBuiltinFinanceQuery(name, args, options) {
  const { callBuiltinFinanceQuery } = await import('./finance-builtin-queries.mjs');
  return callBuiltinFinanceQuery(name, args, options);
}

const accountWrites = new Set([
  'account_create','opening_balance_set','asset_create','asset_update',
  'auxiliary_entity_create','auxiliary_entity_update','auxiliary_requirement_set','auxiliary_allocate',
  'voucher_create','voucher_post','voucher_unpost','voucher_delete',
  'period_set_status','depreciation_run','carry_forward_profit',
]);
export function isBuiltinAccountWrite(name) {
  return accountWrites.has(name);
}

export async function callBuiltinFinanceWrite(name, args, options) {
  if (!isBuiltinAccountWrite(name) && !canRunBuiltinImport(name)) throw Error('model_tool_unknown');
  const { callBuiltinFinanceWrite } = await import('./finance-builtin-writes.mjs');
  return callBuiltinFinanceWrite(name, args, options);
}

export async function loadFinanceMcpRecovery() {
  const { BASELINE_FACT_VALUES, BASELINE_FIELDS } = await import('./business-baseline-contracts.mjs');
  const { isIdentitySourceCountError } = await import('./business-evidence.mjs');
  return { BASELINE_FACT_VALUES, BASELINE_FIELDS, isIdentitySourceCountError };
}
