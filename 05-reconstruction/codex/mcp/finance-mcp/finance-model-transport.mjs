// 旧 MCP 路径继续导出与工作台共用的信封校验。旧调用方可按原名称导入。
export {
  TRANSPORT_VERSION, MODEL_ENVELOPE_VERSION, MODEL_ADAPTER_VERSION,
  OPERATION_CATEGORIES, ENVELOPE_SCOPES, ACCOUNT_SET_ID_SOURCES, CANONICAL_QUERY_NODES,
  TRANSPORT_FAILURES, transportFailure, classifyTransportFailure, createModelEnvelopeValidator,
  validateModelEnvelope, isModelEnvelope, parseModelEnvelope,
} from '../../../../06-workbench/server/finance-mcp-facade.mjs';
