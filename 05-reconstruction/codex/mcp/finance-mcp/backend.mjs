/**
 * backend.mjs — 财税工具的后端适配器
 *
 * 两条固定通道（LOCAL-08）：
 *   - 普通财务工具：`POST {FINANCE_API_BASE}/agent/model-tools/{toolName}`，只接受模型投影信封；
 *   - 税务 / 目录工具：`POST {FINANCE_API_BASE}/agent/tools/{toolName}`，既有输入 / 输出 / 错误不变。
 *
 * 普通财务工具**不允许**在参数错误、HTTP 失败或响应不符合信封时回退到 `/agent/tools/*`：
 * 那条本机兼容通道会返回业务原文，回退即等于绕过输出边界。
 *
 * 环境变量：
 *   FINANCE_API_BASE        后端地址，默认 http://127.0.0.1:8787
 *   FINANCE_API_TOKEN       可选 Bearer Token
 *   FINANCE_API_TIMEOUT_MS  单次请求超时，默认 15000
 */
import {
  parseModelEnvelope,
  transportFailure,
  validateModelEnvelope,
} from "./finance-model-transport.mjs";
import { MODEL_PLAIN_TOOL_NAMES, MODEL_WRITE_TOOL_NAMES } from "./tools.mjs";
import { callBuiltinFinanceQueryCatalog, callBuiltinFinanceContext, callBuiltinFinanceQuery, callBuiltinFinanceWrite, isBuiltinLedgerQuery, matchesRequestedQuery, loadFinanceMcpCatalog, checkWorkbenchBinding } from '../../../../06-workbench/server/finance-mcp-facade.mjs';
const { annotateFinanceCall } = await loadFinanceMcpCatalog();

const API_BASE = String(process.env.FINANCE_API_BASE ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const API_TOKEN = process.env.FINANCE_API_TOKEN || "";
const TIMEOUT_MS = Number(process.env.FINANCE_API_TIMEOUT_MS || 15000);

const MODEL_TOOLS = new Set(MODEL_PLAIN_TOOL_NAMES);
const MODEL_WRITE_TOOLS = new Set(MODEL_WRITE_TOOL_NAMES);

/** 后端调用失败（税务 / 目录通道）统一用这个错误类型。 */
export class BackendError extends Error {
  constructor(code, message, details = null) {
    super(message || code);
    this.name = "BackendError";
    this.code = code;
    this.details = details;
  }
}

/**
 * 模型通道的运输失败：只携带固定失败常量，绝不携带响应片段 / 地址 / 原始异常文本。
 * `failure` 结构与 finance-model-transport 一致，MCP 层直接据此给出 isError。
 */
export class ModelTransportError extends Error {
  constructor(failure) {
    super(failure.error.code);
    this.name = "ModelTransportError";
    this.code = failure.error.code;
    this.failure = failure;
  }
}

/** 少量不需要后端的工具可在这里实现；返回 undefined 表示交给后端。 */
export function localOnly(name) {
  const table = {};
  return table[name];
}

export function backendInfo() {
  // 调试信息不得回显 API_BASE / token / 路径（只给布尔与超时）。
  return { configured: !!API_BASE, timeoutMs: TIMEOUT_MS, hasToken: !!API_TOKEN };
}

const isModelTool = (name) => MODEL_TOOLS.has(name);

function modelFailure(code, forWrite) {
  return new ModelTransportError(transportFailure(code, { forWrite }));
}

function queryRestartRequired() {
  return new BackendError('finance_workbench_restart_required','当前工作台无法核实这项查询的绑定范围。请关闭工作台和宿主，用新版从同一工作区重新启动。');
}

function checkedModelResult(name, args, parsed, forWrite, queryScope) {
  if (!parsed.ok) throw modelFailure(parsed.failure.error.code, forWrite);
  // 旧端点也可能回应。凭证核对使用宿主绑定的缺省期间验回包，同时保留实际发送的正文。
  const requested = queryScope && name === 'finance_query' && args.nodeId === 'voucher.detail' && args.period === undefined
    ? {...args, period:queryScope.period} : args;
  if (!matchesRequestedQuery(name, requested, parsed.envelope)) throw modelFailure('envelope_projection_invalid', forWrite);
  return parsed.envelope;
}

export async function callBuiltinQueryCatalog(args, options) {
  let result;
  try {
    result = await callBuiltinFinanceQueryCatalog(args, options);
  } catch {
    // 旧路将工作台的身份拒绝和内部错误投影为同一固定码。
    throw modelFailure('backend_http_error', false);
  }
  return checkedModelResult('finance_query_catalog', args, validateModelEnvelope(result), false);
}

export async function callBuiltinRead(name, args, options) {
  let result;
  try {
    const read = isBuiltinLedgerQuery(name) ? callBuiltinFinanceQuery : callBuiltinFinanceContext;
    result = await read(name, args, {...options, apiBase:API_BASE});
  } catch (error) {
    if (error.code === 'finance_workbench_restart_required') {
      throw new BackendError(error.code, '端口上正在运行的服务无法确认账库。请关闭旧工作台和宿主，用新版在同一工作区重新启动。');
    }
    if (error.code === 'finance_workbench_database_mismatch') {
      throw new BackendError(error.code, '工作台与宿主的账库不一致，请用同一工作区启动。');
    }
    if (error.code?.startsWith('finance_target_')) {
      throw new BackendError(error.code, '无法核实工作区指定的账库，请检查账库文件和工作区配置。');
    }
    throw modelFailure('backend_http_error', false);
  }
  return checkedModelResult(name, args, validateModelEnvelope(result), false, options.expectedScope);
}

export async function callBuiltinWrite(name, args, options) {
  let result;
  try {
    result = await callBuiltinFinanceWrite(name, args, options);
  } catch (error) {
    if (error.code === 'finance_workbench_database_mismatch') {
      throw new BackendError(error.code, '实际账库与启动时的工作区绑定不符，请核对账库和账套。');
    }
    if (error.code === 'finance_target_readonly') throw new BackendError(error.code, '此宿主以只读模式启动。');
    if (error.code === 'finance_memory_session_required') throw new BackendError(error.code, '请先绑定本机企业账套。');
    if (error.code === 'finance_memory_session_conflict') throw new BackendError(error.code, '调用与当前企业账套不一致。');
    if (error.code === 'finance_target_unavailable' || [5,6].includes(error.errcode & 255)) {
      throw new BackendError('finance_target_unavailable', '账库暂时忙，请稍后重试。');
    }
    throw modelFailure('backend_http_error', true);
  }
  return checkedModelResult(name, args, validateModelEnvelope(result), true);
}

/**
 * 把 MCP 工具调用翻译成后端 HTTP 调用。
 * 普通财务工具返回**已校验的纯数据信封**；税务 / 目录工具返回既有原始 DTO。
 */
export async function callBackend(name, args, catalog, options={}) {
  const modelMode = isModelTool(name);
  const forWrite = modelMode && MODEL_WRITE_TOOLS.has(name);

  // 已核实此次调用时工作台离线，不向随后可能占用该端口的进程发送账务操作。
  if (modelMode && options.workbenchOnline === false) throw modelFailure('backend_unreachable', forWrite);

  if (!API_BASE) {
    if (modelMode) throw modelFailure("backend_not_configured", forWrite);
    throw new BackendError(
      "backend_not_configured",
      `工具 ${name} 需要财税后端，但 FINANCE_API_BASE 为空。请设置后重试。`
    );
  }

  let previousQueryBackend = false;
  const boundBatch = options.boundModelRead && name === 'book_import_batch';
  if (options.boundDatabasePath) {
    // 地址用于送达请求。先核对监听进程实际打开的文件，收件工作台再核库实例、企业和账套。
    let online;
    try {
      const binding = await checkWorkbenchBinding(API_BASE, options.boundDatabasePath, {readQuerySupport:true});
      online = binding.online;
      previousQueryBackend = options.boundModelRead && !binding.boundModelQueries;
    }
    catch (error) {
      // 兼容通道沿用工作台拒绝身份时的固定错误信封，错库请求在发送前截止。
      if (error.code === 'finance_workbench_database_mismatch') throw modelFailure('backend_http_error', forWrite);
      throw new BackendError('finance_workbench_restart_required','无法确认工作台实际打开的账库，请从同一工作区重新启动。');
    }
    if (!online) throw modelFailure('backend_unreachable', forWrite);
  }
  const url = `${API_BASE}${modelMode ? "/agent/model-tools/" : "/agent/tools/"}${encodeURIComponent(name)}`;
  // 税务浏览器的 ACL 校验 / 专用 Edge 启动 / CDP 连接有界但可能超过普通 15s 预算；
  // 仅税务通道保留这些专用超时，普通财务工具固定使用 TIMEOUT_MS。
  const historyTool = ["tax_history_collect", "tax_history_compare"].includes(name);
  const requestTimeoutMs = historyTool ? 180000 : name === "tax_browser_open" ? 60000 : name === "tax_live_collect" ? 90000 : TIMEOUT_MS;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // 仅本机方法执行器注入实际现库身份；不从模型参数推导此凭据/范围。
        ...(modelMode&&options.expectedScope?{
          'X-Workbench-Expected-Database-Instance':encodeURIComponent(options.expectedScope.databaseInstanceId),
          'X-Workbench-Expected-Enterprise-Key':encodeURIComponent(options.expectedScope.enterpriseKey),
          // 旧工作台只比对数字账套，不能验证批次的企业。带条件的范围头让它在原鉴权后拒绝该读取。
          'X-Workbench-Expected-Account-Set':options.importFileId
            ? `import/${options.expectedScope.accountSetId}/${options.importFileId}`
            : (boundBatch ? 'batch/' : '') + options.expectedScope.accountSetId,
          ...(options.boundModelRead ? {'X-Workbench-Bound-Query-Period':options.expectedScope.period} : {}),
        }:{}),
        ...(args?.operationId?{"X-Workbench-Operation-Id":args.operationId}:{}),
        ...(API_TOKEN ? { authorization: `Bearer ${API_TOKEN}` } : {}),
      },
      body: JSON.stringify(args ?? {}),
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    // 仅关联服务器实际返回的原生身份；不改请求ID、不以有ID推断写成功。
    annotateFinanceCall({nativeOperationId:res.headers?.get?.('X-Workbench-Operation-Id')??null});
  } catch (e) {
    if (modelMode) {
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      throw modelFailure(timedOut ? "backend_timeout" : "backend_unreachable", forWrite);
    }
    if (historyTool) throw new BackendError("history_backend_unavailable", "历史查询后端暂不可用");
    const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
    const reason = timedOut
      ? `请求超时（${requestTimeoutMs}ms）`
      : String(e?.cause?.code || e?.message || e);
    throw new BackendError(
      "backend_unreachable",
      `无法连接财税后端 ${API_BASE}：${reason}。请确认 06-workbench 已启动，且 FINANCE_API_BASE 指向它。`,
      { apiBase: API_BASE, tool: name }
    );
  }

  let text;
  try {
    text = await res.text();
  } catch {
    // 响应体读取失败：可能已到后端（写场景后果未知），只回固定常量。
    if (modelMode) throw modelFailure("backend_unreachable", forWrite);
    if (historyTool) throw new BackendError("history_backend_response_unconfirmed", "历史查询后端响应未确认");
    throw new BackendError("backend_unreachable", "后端响应读取失败");
  }

  if (modelMode) {
    if (!res.ok) {
      if (res.status === 409 && (options.importFileId ||
          (previousQueryBackend && (boundBatch || args.accountSetId !== options.expectedScope.accountSetId)))) {
        let reason;
        try { reason = JSON.parse(text).error; } catch { /* 自定义端点仍依原运输错误返回。 */ }
        if (reason === 'finance_method_backend_identity_mismatch') {
          if (options.importFileId) throw new BackendError('finance_workbench_restart_required','工作台无法核实此次导入的账库和企业，请用新版从同一工作区重启。');
          throw queryRestartRequired();
        }
      }
      throw modelFailure("backend_http_error", forWrite);
    }
    const parsed = parseModelEnvelope(text);
    if (options.boundModelRead && parsed.ok && res.headers?.get?.('X-Workbench-Bound-Query') !== '1') {
      const result = parsed.envelope;
      if (boundBatch && result.ok) throw queryRestartRequired();
      if (previousQueryBackend && name === 'finance_query' && args.nodeId === 'voucher.detail' && args.period === undefined &&
          (result.ok ? result.projection.period !== options.expectedScope.period : result.error.code === 'period_required')) {
        throw queryRestartRequired();
      }
    }
    return checkedModelResult(name, args, parsed, forWrite, options.boundModelRead && options.expectedScope);
  }

  let data = null;
  let parsed = true;
  try { data = text ? JSON.parse(text) : null; } catch { parsed = false; }

  if (!res.ok) {
    if (historyTool) throw new BackendError("history_backend_failed", "历史查询后端失败");
    const code = (parsed && data && (data.error || data.code)) || `backend_http_${res.status}`;
    const message = (parsed && data && (data.message || data.error))
      || `后端返回 HTTP ${res.status}：${text.slice(0, 200)}`;
    throw new BackendError(code, message, parsed ? data : { raw: text.slice(0, 500) });
  }
  if (!parsed) {
    if (historyTool) throw new BackendError("history_backend_invalid_json", "历史查询后端响应无效");
    throw new BackendError(
      "backend_invalid_json",
      `后端返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`,
      { tool: name }
    );
  }
  return data;
}
