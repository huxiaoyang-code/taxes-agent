import { annotateFinanceCall } from './finance-call-context.mjs';
import { resolveDirectFinanceTarget } from './direct-finance-target.mjs';
import { MODEL_ADAPTER_VERSION, projectStaticQueryCatalog } from './finance-model-adapter.mjs';
import { safeErrorProjection } from './finance-output-policy.mjs';
import { currentRequestMetadata, extractOperationMetadata, withRequestMetadata } from './local-audit-coordinator.mjs';

function matchesExpectedScope(args, expected) {
  if (args.accountSetId !== expected.accountSetId) return false;
  try {
    const { scope } = resolveDirectFinanceTarget({ accountSetId: args.accountSetId, period: expected.period });
    return scope.databaseInstanceId === expected.databaseInstanceId && scope.enterpriseKey === expected.enterpriseKey;
  } catch {
    return false;
  }
}

export function callBuiltinFinanceQueryCatalog(args = {}, { expectedScope } = {}) {
  // MCP 已校验请求中的操作号。缺省时由工作台生成，和当前调用记录关联。
  const operationId = Object.getOwnPropertyDescriptor(args, 'operationId')?.value;
  return withRequestMetadata({ actor: 'mcp', operationId, explicit: operationId !== undefined }, () => {
    annotateFinanceCall({ nativeOperationId: currentRequestMetadata().operationId });
    // 与工作台 readBody 一致，按序列化 JSON 的 UTF-16 码元计数，超限沿用原后端拒绝回包。
    if (JSON.stringify(args).length > 5_000_000) throw new Error('body_too_large');
    // 原 HTTP 方法校验先于模型投影。携带调用方注入的范围时只读核验真实库身份。
    if (expectedScope && !matchesExpectedScope(args, expectedScope)) {
      throw Object.assign(new Error('finance_method_backend_identity_mismatch'), { code: 'finance_method_backend_identity_mismatch' });
    }
    try {
      const { payload } = extractOperationMetadata(args, { actor: 'mcp' });
      return projectStaticQueryCatalog(payload);
    } catch (error) {
      // 沿用模型入口对审计元数据错误的安全投影。
      return { ...safeErrorProjection(error, { operation: 'finance_query_catalog' }),
        adapter: MODEL_ADAPTER_VERSION, channel: 'model', rawValuesIncluded: false };
    }
  });
}
