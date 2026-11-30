// 本机原生工具和模型调用沿用同一公开入口。
export {
  AGENT_TOOL_NAMES,
  AUXILIARY_ACTION_TO_TOOL,
  ToolError,
  callAgentTool,
  decodeFiles,
  prepareBankDraft,
  taxAcquisition,
  taxBrowserSessions,
  taxGateway,
  taxHistoryCollection,
  taxLiveCollection,
} from './agent-tools-raw.mjs';

// 首次模型调用时加载投影入口。后续调用和本机引用读取共用该实例。
let financeModelEntryPromise = null;
export async function callAgentModelTool(name, args = {}) {
  if (!financeModelEntryPromise) financeModelEntryPromise = import("./finance-model-entry.mjs");
  const entry = await financeModelEntryPromise;
  return entry.callModelTool(name, args);
}
