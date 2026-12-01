// finance-mcp 调用工作台的唯一源码入口。信封校验可单独冷启动。
export {
  TRANSPORT_VERSION, MODEL_ENVELOPE_VERSION, MODEL_ADAPTER_VERSION,
  OPERATION_CATEGORIES, ENVELOPE_SCOPES, ACCOUNT_SET_ID_SOURCES, CANONICAL_QUERY_NODES,
  TRANSPORT_FAILURES, transportFailure, classifyTransportFailure, createModelEnvelopeValidator,
  validateModelEnvelope, isModelEnvelope, parseModelEnvelope,
} from './finance-model-envelope.mjs';
