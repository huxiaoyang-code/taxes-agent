// finance-mcp 调用工作台的唯一源码入口。信封校验可单独冷启动。
export {
  TRANSPORT_VERSION, MODEL_ENVELOPE_VERSION, MODEL_ADAPTER_VERSION,
  OPERATION_CATEGORIES, ENVELOPE_SCOPES, ACCOUNT_SET_ID_SOURCES, CANONICAL_QUERY_NODES,
  TRANSPORT_FAILURES, transportFailure, classifyTransportFailure, createModelEnvelopeValidator,
  validateModelEnvelope, isModelEnvelope, parseModelEnvelope,
} from './finance-model-envelope.mjs';
export { PAGE_LIMIT, matchesRequestedQuery } from './query-view-contract.mjs';

// 旧信封入口也经本门面加载。按需取得目录和恢复合同，保持独立校验的冷启动行为。
export function loadFinanceMcpCatalog() {
  return import('./finance-mcp-catalog.mjs');
}

export function loadFinanceMcpService() {
  return import('./finance-mcp-service.mjs');
}

export async function loadFinanceMcpRecovery() {
  const { BASELINE_FACT_VALUES, BASELINE_FIELDS } = await import('./business-baseline-contracts.mjs');
  const { isIdentitySourceCountError } = await import('./business-evidence.mjs');
  return { BASELINE_FACT_VALUES, BASELINE_FIELDS, isIdentitySourceCountError };
}
