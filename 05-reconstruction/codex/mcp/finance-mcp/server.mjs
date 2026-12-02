#!/usr/bin/env node
/**
 * finance-mcp — 财税工作台 MCP Server（stdio）
 *
 * 工具契约见 tools.mjs；默认 direct 工具面直接调用业务，自动记录每次调用：
 *   - skills_list / skills_read：本进程读取本机 Skill 资源；
 *   - finance_* 新业务工具：直接复用固定核算模块，输出模型受限摘要和本机人读底稿；
 *   - 其他工具：经 backend.mjs 转发 HTTP，普通财务工具走模型摘要通道，税务/目录走既有通道。
 * 原则：工具描述与调用结果必须真实——未实现的工具返回 isError，绝不伪装成功。
 *
 * 运行：node server.mjs   （由 Codex config.toml 以 stdio 方式拉起）
 * 后端：FINANCE_API_BASE，默认 http://127.0.0.1:8787
 */
import { createInterface } from "node:readline";
import { readFileSync, existsSync, openSync, closeSync, fstatSync, lstatSync, readSync, realpathSync, statSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve, isAbsolute, posix } from "node:path";
import { callBackend, callBuiltinQueryCatalog, callBuiltinRead, callBuiltinWrite, backendInfo, BackendError, ModelTransportError } from "./backend.mjs";
import { CANONICAL_QUERY_NODES, isModelEnvelope, validateModelEnvelope } from "./finance-model-transport.mjs";
import { TOOL_BY_NAME, validateArgs, ToolCallError, MODEL_PLAIN_TOOL_NAMES, MODEL_WRITE_TOOL_NAMES } from "./tools.mjs";
import { assertImportArgumentsMatchOwner, assertWorkbenchFile, canRunBuiltinImport, checkWorkbenchBinding, isBuiltinAccountWrite, isBuiltinLedgerQuery, loadFinanceMcpService, readWorkspaceDatabaseBinding, selectBuiltinWriteWorkspace, verifyWorkspaceDatabasePath } from '../../../../06-workbench/server/finance-mcp-facade.mjs';
import {listDirectTools,directTools} from './direct-tool-catalog.mjs';
import {FINANCE_MCP_DISCOVERY} from '../../hosts/shared/task-routing.mjs';
import {boundDatabaseError, loadBusinessHost} from '../../hosts/shared/business-session-binding.mjs';
import {DIRECT_TOOL_NAMES} from './direct-tools.mjs';
import {skillMetadata} from './skill-metadata.mjs';
import {directRecovery,directErrorCode,directSchemaDiagnostics,directInterpretationDiagnostics,voucherCorrectionDiagnostics,DIRECT_MATERIAL_DIAGNOSTIC_TOOLS} from './direct-recovery.mjs';

// 已生成的工作区仍可显式断言 direct。旧配置留在独立仓库。
if ((process.env.FINANCE_MCP_PROFILE ?? 'direct') !== 'direct') {
  throw new Error('finance_mcp_profile_invalid: use the direct host configuration');
}
// Windows 可按目录启用大小写敏感。名称仅大小写不同时，核实文件或最近已存在的父目录。
function sameHostPath(configured, actual) {
  if (typeof configured !== 'string' || typeof actual !== 'string' || !isAbsolute(configured) || !isAbsolute(actual)) return false;
  let left = resolve(configured), right = resolve(actual);
  if (left === right) return true;
  if (process.platform !== 'win32' || left.toLowerCase() !== right.toLowerCase()) return false;
  try {
    for (;;) {
      const a = lstatSync(left, { bigint: true, throwIfNoEntry: false });
      const b = lstatSync(right, { bigint: true, throwIfNoEntry: false });
      if (a || b) {
        return Boolean(a && b && a.dev === b.dev && a.ino === b.ino
          && realpathSync.native(left) === realpathSync.native(right));
      }
      // 初启时账库或会话可能尚未创建。未创建的部分须逐段同名。
      if (basename(left) !== basename(right) || dirname(left) === left) return false;
      left = dirname(left);
      right = dirname(right);
    }
  } catch {
    return false;
  }
}

// 启动配置与工作区同时选中内置执行才启用。旧工作区、自定义端点和鉴权沿用原调用。
function builtinHostAt(workspace) {
  if (!isAbsolute(workspace ?? '') || !existsSync(join(workspace, '.finance', 'host.json'))) return null;
  return loadBusinessHost(workspace, {builtinOnly:true});
}
const sessionWorkspace = isAbsolute(process.env.FINANCE_BUSINESS_SESSION ?? '')
  ? dirname(dirname(process.env.FINANCE_BUSINESS_SESSION)) : null;
const workspaceHost = builtinHostAt(process.cwd()) ?? builtinHostAt(process.env.FINANCE_WORKSPACE) ?? builtinHostAt(sessionWorkspace);
function workspaceModelBackend(env, config) {
  if (!config && env.FINANCE_WORKSPACE && env.FINANCE_MODEL_BACKEND === 'builtin') return 'database_conflict';
  if (!config) return 'http';
  const {mcpEnv} = config;
  // 内置现场保存的地址是本次授权目标。进程覆盖它不能把业务或令牌转发到另一工作台。
  if (env.FINANCE_API_BASE !== '' && mcpEnv.FINANCE_API_BASE !== env.FINANCE_API_BASE?.replace(/\/+$/, '')) return 'endpoint_conflict';
  if ((env.FINANCE_WORKSPACE && !sameHostPath(config.workspace, env.FINANCE_WORKSPACE)) ||
      !sameHostPath(config.workspace, sessionWorkspace) ||
      !sameHostPath(mcpEnv.FINANCE_BUSINESS_SESSION, env.FINANCE_BUSINESS_SESSION) ||
      !sameHostPath(config.databasePath, mcpEnv.FINANCE_DATABASE_PATH) ||
      !sameHostPath(mcpEnv.FINANCE_DATABASE_PATH, env.FINANCE_DATABASE_PATH)) return 'database_conflict';
  if (env.FINANCE_API_BASE === '') return 'http';
  if (env.FINANCE_MODEL_BACKEND !== 'builtin' || mcpEnv.FINANCE_API_TOKEN || env.FINANCE_API_TOKEN) return 'http';
  return 'builtin';
}
const selectedBackend = workspaceModelBackend(process.env, workspaceHost);
const builtinModelBackend = selectedBackend === 'builtin';
// 旧版生成的内置配置没有单列工作区。业务 worker 继承已与账库、会话核对的位置。
if (builtinModelBackend) process.env.FINANCE_WORKSPACE = workspaceHost.workspace;
const useWorkspaceIdentity = workspaceHost && !workspaceHost.mcpEnv.FINANCE_API_TOKEN && !process.env.FINANCE_API_TOKEN &&
  (builtinModelBackend || selectedBackend === 'http');
const checkSelectedWorkbench = () => checkWorkbenchBinding(workspaceHost.mcpEnv.FINANCE_API_BASE, workspaceHost.databasePath);
if (builtinModelBackend && existsSync(process.env.FINANCE_DATABASE_PATH)) {
  assertWorkbenchFile(process.env.FINANCE_API_BASE, process.env.FINANCE_DATABASE_PATH);
  if (readWorkspaceDatabaseBinding(workspaceHost.workspace, workspaceHost.databasePath)) {
    verifyWorkspaceDatabasePath(workspaceHost.workspace, workspaceHost.databasePath, {remember:false});
  }
}
if (builtinModelBackend) selectBuiltinWriteWorkspace(workspaceHost.workspace, workspaceHost.databasePath, workspaceHost.host);
const {
  validateSchemaValue, callDirectFinanceTool, getFinanceSummarySafeDiagnostics,
  PREBOOK_INPUT_SCHEMA, PREBOOK_REPLIES_SCHEMA, BASELINE_OBSERVATIONS_SCHEMA,
  validateDirectInput,
  withFinanceCall, currentFinanceCall, annotateFinanceCall, hasDomainManagedSources,
  resolveDirectFinanceTarget, nativeVoucherObservation,
  PLUGIN_SKILL_FILES, MOVED_SKILL_REFERENCES,
  assertBusinessSessionToolTarget, readBusinessSessionFile, resolveBusinessSessionBinding, prepareBusinessMemory,
  needsBoundQuery, boundAccountDirectory, MODEL_TOOL_INVENTORY, resolveContextAccountSelection, retainDirectMethodProjection,
} = await loadFinanceMcpService();
// 生成配置可能早于首次绑账。此进程的上下文以启动时的选择为准。
let startupSession;
let sessionRestartRequired = false;
if(process.env.FINANCE_AUDIT_MODE==='bound_account'&&process.env.FINANCE_BUSINESS_SESSION&&existsSync(process.env.FINANCE_BUSINESS_SESSION)){
  const {loadBoundBusinessSession}=await import('../../hosts/shared/business-session.mjs');
  const workspace=workspaceHost?.workspace??dirname(dirname(process.env.FINANCE_BUSINESS_SESSION));
  let bound;
  try {bound=loadBoundBusinessSession(workspace,{previousInstallation:process.env.FINANCE_MODEL_BACKEND==='builtin' && !builtinModelBackend});}
  catch(error){throw builtinModelBackend?await boundDatabaseError(error,workspace,checkSelectedWorkbench):error;}
  if(!sameHostPath(bound.path,process.env.FINANCE_BUSINESS_SESSION)||!sameHostPath(bound.session.databasePath,process.env.FINANCE_DATABASE_PATH))throw Error('host_business_binding_mismatch');
  process.env.FINANCE_AUDIT_DIR=bound.session.auditDir;
  startupSession=bound.session;
} else {
  try { startupSession=readBusinessSessionFile(); }
  catch { /* 旧工作区仍可发现工具，业务调用会返回会话错误。 */ }
}
function queryDatabaseFile(path) {
  try { return statSync(path, {bigint:true}); }
  catch { return null; }
}
const startupDatabaseFile = startupSession && queryDatabaseFile(startupSession.databasePath);
const contextQueries = new Set(MODEL_TOOL_INVENTORY.context);
const accountQueries = new Set([...contextQueries, ...MODEL_TOOL_INVENTORY.projected]);

async function assertStartupDatabase(name, args) {
  if (!startupSession) {
    if (builtinModelBackend && !existsSync(workspaceHost.databasePath)) {
      const missing = Object.assign(new Error('finance_target_database_missing'),{code:'finance_target_database_missing'});
      const failure = await boundDatabaseError(missing, workspaceHost.workspace, checkSelectedWorkbench);
      if (failure !== missing) throw new ToolCallError(failure.code,failure.message);
    }
    if (needsBoundQuery(name,args)) throw new ToolCallError('query_session_required','先绑定本机账套与期间，再读取逐笔索引或核对明细。');
    throw new ToolCallError('finance_memory_session_required','请先绑定企业账套，再启动宿主查账。');
  }
  const path = startupSession.databasePath;
  const file = queryDatabaseFile(path);
  if (!startupDatabaseFile?.isFile() || !file?.isFile() || file.ino === 0n ||
      file.dev !== startupDatabaseFile.dev || file.ino !== startupDatabaseFile.ino ||
      (process.env.FINANCE_DATABASE_PATH && !sameHostPath(path,process.env.FINANCE_DATABASE_PATH))) {
    throw new ToolCallError('finance_workbench_database_mismatch','当前账库与宿主启动时的绑定不符，请重新核对工作区。');
  }
}
const reviewOnly=process.env.FINANCE_DIRECT_ROLE==='delivery_reviewer';
if(process.env.FINANCE_DIRECT_ROLE&&!reviewOnly)throw Error('finance_direct_role_invalid');
if(reviewOnly&&!process.env.FINANCE_BUSINESS_SESSION)throw Error('finance_delivery_session_required');
const reviewTools=new Set(['finance_period_review','finance_query','finance_query_catalog']);
const availableForRole=tool=>!reviewOnly||reviewTools.has(tool.name);
const LISTED_TOOLS = listDirectTools(process.env.FINANCE_QUERY_DISCOVERY).filter(availableForRole);
const catalogView = {canonicalQueryCatalog: process.env.FINANCE_QUERY_DISCOVERY === 'canonical'};
const CALLABLE_TOOL_NAMES = new Set(directTools.filter(availableForRole).map(t => t.name));

// Claude Code 会过滤根带组合关键字的工具。恒真的 if 使 then 中的原约束仍对整个参数对象生效。
// 只调整 tools/list 的展示；tools/call 和嵌套原生调用继续按 TOOL_BY_NAME 的原合同校验。
function listedTool({name, description, inputSchema, annotations}) {
  if(reviewOnly&&name==='finance_period_review'){
    description='用 delivery.reviewVersion 复算指定送审版，{delivery:{}} 核最近送审版。返回 package 且 outstanding=0 即结束并交会计。仅 blocked 时按队列中的 issue 取证，按 role 接返工。';
    inputSchema={type:'object',additionalProperties:false,required:['delivery'],properties:{delivery:inputSchema.properties.delivery}};
  }
  if (['oneOf', 'anyOf', 'allOf'].some(key => Object.hasOwn(inputSchema, key))) {
    const root = {...inputSchema}, constraints = {};
    for (const key of ['oneOf', 'anyOf', 'allOf', 'if', 'then', 'else']) {
      if (Object.hasOwn(root, key)) {
        constraints[key] = root[key];
        delete root[key];
      }
    }
    inputSchema = {...root, if: {}, then: constraints};
  }
  return {name, description, inputSchema, ...(annotations ? {annotations} : {})};
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const RECON = join(__dirname, "..", "..", ".."); // 05-reconstruction/
const CATALOG = JSON.parse(readFileSync(join(RECON, "catalog.json"), "utf8"));
// 技能源固定在服务所属仓库。
const PLUGIN_SKILLS_DIR = join(RECON, "..", "plugins", "finance", "skills");
if (process.env.FINANCE_SKILLS_DIR !== undefined && (!isAbsolute(process.env.FINANCE_SKILLS_DIR) || resolve(process.env.FINANCE_SKILLS_DIR) !== resolve(PLUGIN_SKILLS_DIR))) {
  throw new Error("finance_external_skills_not_supported");
}

const SERVER = { name: "finance-mcp", version: "0.2.0" };
const PROTOCOL = "2025-06-18";

// ------------------------------------------------------------------ 资源读取
const focusedSkills = process.env.FINANCE_SKILL_DISCOVERY === 'focused';
const pluginMarkdown = new Set(PLUGIN_SKILL_FILES.filter(file => file.endsWith('.md')));
const primaryResources = [...pluginMarkdown].filter(file => file.endsWith('/SKILL.md'));

// 在旧目录内已存在的专用正文有优先权，三份历史税务路径明确指向同一插件正文。
const sharedTaxReferences = new Map([
  ['taxes-company-advisor/references/planning-cash.md', 'tax-review/references/planning-cash.md'],
  ['tax-filing/references/summary-calculation.md', 'tax-review/references/summary-calculation.md'],
  ['tax-filing/references/supported-obligations.md', 'tax-review/references/supported-obligations.md'],
]);

function listSkillFiles() {
  return [...pluginMarkdown, ...Object.keys(MOVED_SKILL_REFERENCES)].sort();
}

function skillLocation(resource) {
  const name = posix.normalize(String(resource || '').replaceAll('\\', '/').split(/[?#]/)[0]);
  const canonical = Object.hasOwn(MOVED_SKILL_REFERENCES, name) ? MOVED_SKILL_REFERENCES[name] : sharedTaxReferences.get(name);
  const file = canonical ?? name;
  if (!pluginMarkdown.has(file)) throw new ToolCallError('skill_not_found', 'skill_not_found');
  return {root: PLUGIN_SKILLS_DIR, file, ...(canonical && {resolvedResource:canonical})};
}

function readSkill({root, file}, headerOnly = false) {
  const path = join(root, file);
  let fd;
  try {
    // 只读取已随包登记的普通文件，目录链接、替换文件及指向外部的硬链接均不披露。
    if (realpathSync(path) !== path) throw Error();
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw Error();
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== stat.ino || opened.dev !== stat.dev || realpathSync(path) !== path) throw Error();
    if (!headerOnly) return readFileSync(fd, 'utf8');
    const prefix = Buffer.alloc(Math.min(opened.size, 16384));
    const length = readSync(fd, prefix, 0, prefix.length, 0);
    return prefix.toString('utf8', 0, length);
  } catch { throw new ToolCallError('skill_not_found', 'skill_not_found'); }
  finally { if (fd !== undefined) closeSync(fd); }
}

function listSkills(view) {
  if (view === 'focused' || (!view && focusedSkills)) {
    const entries = primaryResources.map(resource => {
      const {name, description} = skillMetadata(resource, readSkill(skillLocation(resource), true));
      return {name, description, resource};
    });
    return {entries};
  }
  const files = listSkillFiles(), labels = {}, entries = [];
  for (const file of files) {
    const header = readSkill(skillLocation(file), true);
    labels[file] = header.match(/^#\s+(.+)$/m)?.[1]?.trim() || file;
    if (file.endsWith('/SKILL.md')) entries.push(skillMetadata(file, header, {includeRole:true}));
  }
  return {files, labels, entries};
}

// ------------------------------------------------------------------ 工具实现
/** 读取 legacy_book_import 的本机 CSV 路径（与 Codex 同机时免 base64）。 */
function readPathTexts(args) {
  const texts = { ...(args.texts || {}) };
  const encoding = args.encoding || "utf-8";
  for (const key of ["meta", "accounts", "openings", "vouchers"]) {
    const p = args.paths[key];
    if (!p) continue;
    texts[key] = new TextDecoder(encoding).decode(readFileSync(String(p)));
  }
  return texts;
}

async function preflightTool(name,args={}) {
  const spec = TOOL_BY_NAME.get(name);
  if (!spec) throw new ToolCallError("unknown_tool", "unknown_tool");
  if (!CALLABLE_TOOL_NAMES.has(name)) throw new ToolCallError('tool_not_available', 'tool_not_available');
  if(reviewOnly&&name==='finance_period_review'&&!args?.delivery)throw new ToolCallError('invalid_arguments','invalid_arguments');

  // schema 前置拒绝：只回字段名 / 枚举常量，不四显调用参数值。
  const problems = validateArgs(spec.inputSchema, args);
  const domainProblems=hasDomainManagedSources(name)||name==='finance_rules'?validateSchemaValue(spec.inputSchema,args):undefined;
  if (problems.length||domainProblems?.length) {
    let diagnostics;
    if(name==='voucher_correct') diagnostics=voucherCorrectionDiagnostics(spec.inputSchema,domainProblems,args);
    else if(DIRECT_MATERIAL_DIAGNOSTIC_TOOLS.has(name)) diagnostics=directSchemaDiagnostics(spec.inputSchema,domainProblems??validateSchemaValue(spec.inputSchema,args));
    throw new ToolCallError("invalid_arguments", "invalid_arguments", { tool: spec.name, ...(diagnostics??{problems:name==='finance_tax_summary_calculate'?['finance_summary_arguments_invalid']:problems}) });
  }
  if (spec.status === "unavailable") {
    throw new ToolCallError("not_implemented", "not_implemented", { tool: spec.name });
  }
  if (selectedBackend === 'endpoint_conflict' && !name.startsWith('skills_')) {
    throw new ToolCallError('finance_workbench_endpoint_mismatch', '宿主连接地址与工作区登记的工作台不一致。请用同一工作区的配置重新启动宿主和工作台。');
  }
  if (selectedBackend === 'database_conflict' && name !== 'finance_query_catalog' && !name.startsWith('skills_')) {
    throw new ToolCallError('finance_workbench_database_mismatch', '宿主账库与工作区配置不一致，请用同一工作区启动。');
  }
  const memoryScopeTools=new Set(['finance_memory_prepare','finance_company_context','finance_method_read','finance_case_search','finance_memory_propose','finance_method_run']);
  const allowHistoricalPeriod=!memoryScopeTools.has(name)&&!MODEL_WRITE_TOOL_NAMES.includes(name)&&(MODEL_PLAIN_TOOL_NAMES.includes(name)||spec.annotations?.readOnlyHint===true||(name==='finance_period_review'&&!args?.delivery));
  const restartMessage='工作区绑定已变更，请关闭宿主并以新账套重新启动。';
  if (sessionRestartRequired) throw new ToolCallError('finance_memory_session_restart_required', restartMessage);
  const selection = contextQueries.has(name) ? resolveContextAccountSelection(name,args) : undefined;
  const targetArgs = selection ? {...args,accountSetId:selection.accountSetId} : args;
  const boundImport = Boolean(startupSession && canRunBuiltinImport(name));
  const boundHttpImport = boundImport && !builtinModelBackend;
  // 和工作区只读核库一样，给并发冷启动时的 SQLite 日志恢复最多一秒。
  try{assertBusinessSessionToolTarget(name,targetArgs,{allowHistoricalPeriod,startupSession,busyTimeoutMs:builtinModelBackend?1000:0,
    importScopeAtReceiver:boundHttpImport});}
  catch(error){
    if(error.code==='finance_memory_session_required')throw new ToolCallError(error.code,'请先绑定企业账套，再启动宿主查账。');
    if(error.code==='finance_memory_session_restart_required'){
      sessionRestartRequired = true;
      throw new ToolCallError(error.code,restartMessage);
    }
    if(builtinModelBackend && error.code==='finance_target_unavailable' && [5,6].includes(error.cause?.errcode & 255)){
      throw new ToolCallError(error.code,'账库暂时忙，请稍后重试。');
    }
    if(builtinModelBackend && error.code==='finance_target_database_missing'){
      const failure=await boundDatabaseError(error,dirname(dirname(process.env.FINANCE_BUSINESS_SESSION)),checkSelectedWorkbench);
      if(failure!==error)throw new ToolCallError(failure.code,failure.message);
    }
    throw new ToolCallError(/^finance_memory_[a-z0-9_]+$/.test(error?.code)?error.code:'finance_memory_session_invalid','finance_memory_session_invalid');
  }
  if (builtinModelBackend && isBuiltinAccountWrite(name) && !startupSession) {
    throw new ToolCallError('finance_memory_session_required','请先绑定企业账套，再启动宿主写账。');
  }
  if (accountQueries.has(name) || (startupSession && isBuiltinAccountWrite(name)) || boundImport) {
    await assertStartupDatabase(name,args);
  }
  return {spec, selection, boundImport, boundHttpImport};
}
// 资料工具可以在首次建账前使用；会读取或向计算脚本提供实际账库的入口须核对同一现场。
function usesWorkspaceDatabase(name, args) {
  if (!DIRECT_TOOL_NAMES.has(name)) return true;
  if (['finance_prebook_review','finance_rules','finance_record_contract'].includes(name)) return false;
  if (name === 'finance_period_review') return !args.unboundCalls;
  if (name === 'finance_workpaper' || name === 'finance_tax_calculate') return Boolean(args.target || args.dbPath || args.manifestPath);
  if (name === 'finance_calculation_run') return existsSync(workspaceHost.databasePath) ||
    Boolean(readWorkspaceDatabaseBinding(workspaceHost.workspace, workspaceHost.databasePath));
  return true;
}

async function callTool(name, args = {}, executionOptions={}) {
  const {spec, selection, boundImport, boundHttpImport}=await preflightTool(name,args);
  const contextTool = selection !== undefined;
  const accountQuery = accountQueries.has(name);
  const boundModelRead = contextTool || isBuiltinLedgerQuery(name);
  const builtinRead = builtinModelBackend && boundModelRead;
  const boundAccountWrite = startupSession && isBuiltinAccountWrite(name);
  const builtinWrite = builtinModelBackend && (boundAccountWrite || canRunBuiltinImport(name));
  const financialTool = name !== 'finance_query_catalog' && !name.startsWith('skills_');
  // 长时间运行的宿主也需识别工作台在同一端口重启后改开了别的账库。
  if (useWorkspaceIdentity && financialTool && !accountQuery &&
      (DIRECT_TOOL_NAMES.has(name) || process.env.FINANCE_API_BASE !== '')) {
    try { executionOptions = {...executionOptions, workbenchOnline:await checkSelectedWorkbench()}; }
    catch (error) {
      if (error.code === 'finance_workbench_restart_required') {
        throw new ToolCallError(error.code, '端口上正在运行的服务无法确认账库。请关闭旧工作台和宿主，用新版在同一工作区重新启动。');
      }
      throw new ToolCallError('finance_workbench_database_mismatch', '工作台与宿主的账库不一致，请用同一工作区启动。');
    }
    if (usesWorkspaceDatabase(name,args) && (builtinWrite || DIRECT_TOOL_NAMES.has(name) || executionOptions.workbenchOnline)) {
      if (args.dbPath !== undefined && !sameHostPath(workspaceHost.databasePath,args.dbPath)) {
        throw new ToolCallError('finance_workbench_database_mismatch','工具指定的账库与当前工作区不一致。');
      }
      try { verifyWorkspaceDatabasePath(workspaceHost.workspace, workspaceHost.databasePath); }
      catch (error) {
        if (error.code === 'finance_workbench_database_mismatch') throw new ToolCallError(error.code,error.message);
        if (error.code === 'finance_target_unavailable' || [5,6].includes(error.errcode & 255)) {
          throw new ToolCallError('finance_target_unavailable','账库暂时忙，请稍后重试。');
        }
        throw new ToolCallError('finance_target_database_invalid','无法核实工作区指定的账库，请检查账库文件和工作区配置。');
      }
    }
  }
  // 字段映射已经由最外层记录器在执行前实读；原业务工具不接收审计元数据。
  if(Object.hasOwn(args,'businessEvidence')&&!hasDomainManagedSources(name)&&!['voucher_create','voucher_post'].includes(name)){const {businessEvidence,...businessArgs}=args;args=businessArgs;}
  if (DIRECT_TOOL_NAMES.has(name)) {
    try { validateDirectInput(spec.inputSchema,args); const result=await callDirectFinanceTool(name,args,{invokeNativeTool:async(nativeName,nativeArgs,expectedScope)=>{
      const {result:nativeResult}=await executeRecordedTool(nativeName,nativeArgs,undefined,{expectedScope});
      if(isModelEnvelope(nativeResult)){const checked=validateModelEnvelope(nativeResult);if(!checked.ok)throw new ToolCallError('finance_memory_native_result_unconfirmed','finance_memory_native_result_unconfirmed');return checked.envelope;}
      // 此值刚从上方真实工具合同/固定投影分派返回；方法包装复用相同可见结果。
      return retainDirectMethodProjection(nativeName,nativeResult);
    }});
    // 材料页已计算 text/structured/_meta 整包预算；不在此追加或覆盖其真实导航。
    if(name.startsWith('finance_baseline_')||Array.isArray(result?.nextSteps))return result;
    const nextSteps=directRecovery(name,{status:result?.status,code:result?.error?.code});return nextSteps.length?{...result,nextSteps}:result; }
    catch(error) {
      const safeDiagnostics=name==='finance_tax_summary_calculate'?getFinanceSummarySafeDiagnostics(error):undefined;
      let details=safeDiagnostics?{safeDiagnostics}:undefined;
      if(name==='finance_baseline_materials'&&error?.code==='finance_baseline_interpretation_invalid')details=directInterpretationDiagnostics(error.details?.interpretation);
      if(name==='finance_baseline_materials'&&error?.code==='finance_baseline_observations_input_invalid')details=directSchemaDiagnostics(BASELINE_OBSERVATIONS_SCHEMA,error.details?.problems,'input');
      if(name==='finance_prebook_review'&&error?.code==='finance_prebook_prepared_input_invalid')details=directSchemaDiagnostics(PREBOOK_INPUT_SCHEMA,error.details?.problems,'input');
      if(name==='finance_prebook_review'&&error?.code==='finance_prebook_prepared_reply_invalid')details=directSchemaDiagnostics(PREBOOK_REPLIES_SCHEMA,error.details?.problems,'replies');
      if(name!=='finance_tax_summary_calculate'&&error?.code==='finance_input_invalid')details=DIRECT_MATERIAL_DIAGNOSTIC_TOOLS.has(name)?directSchemaDiagnostics(spec.inputSchema,error.details?.problems):error.details;
      throw new ToolCallError(DIRECT_MATERIAL_DIAGNOSTIC_TOOLS.has(name)?directErrorCode(error?.code):/^(finance|agency)_[a-z0-9_]+$/.test(error?.code)?error.code:'finance_direct_call_failed','finance_direct_call_failed',details);
    }
  }

  // ---- 纯本地资源工具（只读本机 skill 文件；不是业务原文通道）----
  if (name === "skills_list") return listSkills(args.view);
  if (name === "skills_read") {
    const location = skillLocation(args.resource);
    return {resource:args.resource, ...(location.resolvedResource && {resolvedResource:location.resolvedResource}), markdown:readSkill(location)};
  }
  // ---- legacy_book_import：本机路径读盘 + 默认预检 ----
  const payload = { ...args };
  const boundDirectory = contextTool && !selection.failure && selection.accountSetId === undefined;
  if (accountQuery) {
    // 所有账务查询均使用进程启动时的身份，包括旧配置和带令牌的 HTTP 路径。
    if (executionOptions.expectedScope && ['accountSetId','enterpriseKey','databaseInstanceId'].some(
        key => executionOptions.expectedScope[key] !== startupSession.scope[key])) {
      throw new ToolCallError('finance_memory_session_conflict','调用与当前绑定账套不一致。');
    }
    // 已迁查询的账套与缺省期间在模型参数快照通过后使用。原始正文继续参与鉴权和两级预算。
    if (!boundModelRead) payload.accountSetId = startupSession.scope.accountSetId;
    executionOptions = {...executionOptions, expectedScope:startupSession.scope, boundModelRead, boundDatabasePath:startupSession.databasePath};
  }
  if (boundAccountWrite || boundImport) {
    if (executionOptions.expectedScope && ['databaseInstanceId','enterpriseKey','accountSetId','period'].some(
        key => executionOptions.expectedScope[key] !== startupSession.scope[key])) {
      throw new ToolCallError('finance_memory_session_conflict', '调用与当前绑定账套不一致。');
    }
    // 导入正文是否有编号决定建账或追加，文件身份只随宿主的条件头送达。
    executionOptions = {...executionOptions, expectedScope:startupSession.scope, boundDatabasePath:startupSession.databasePath,
      ...(boundHttpImport && {importFileId:`${startupDatabaseFile.dev}/${startupDatabaseFile.ino}`})};
  }
  if (name === "legacy_book_import" || name === "book_import_incremental") {
    if (args.paths && typeof args.paths === "object") {
      try {
        payload.texts = readPathTexts(args);
      } catch {
        // 不回显路径、文件名或原始异常。
        throw new ToolCallError("path_read_failed", "path_read_failed");
      }
    }
    // 默认预检；只有显式 dryRun=false 才落库。
    payload.dryRun = args.dryRun === false ? false : true;
  }

  // 普通财务工具 → 固定模型通道（返回已校验信封）；税务 / 目录 → 既有原始通道。
  const boundHttpCall = useWorkspaceIdentity && executionOptions.workbenchOnline && existsSync(workspaceHost.mcpEnv.FINANCE_BUSINESS_SESSION);
  if (!accountQuery && !builtinWrite && !boundHttpImport && (process.env.FINANCE_CORRECTION_SOURCE_DIGEST || boundHttpCall)
      && MODEL_PLAIN_TOOL_NAMES.includes(name) && payload.accountSetId !== undefined) {
    const binding = resolveBusinessSessionBinding();
    if (!binding || Number(payload.accountSetId) !== binding.scope.accountSetId) {
      throw new ToolCallError('finance_memory_session_conflict','finance_memory_session_conflict');
    }
    // 沿用原模型 HTTP 的范围头，在收到业务请求的工作台再核实绑定的库实例与同号企业。
    payload.accountSetId = binding.scope.accountSetId;
    executionOptions = { ...executionOptions, expectedScope: binding.scope };
  }
  let result;
  if (builtinModelBackend && name === 'finance_query_catalog') result = await callBuiltinQueryCatalog(payload, executionOptions);
  else if (builtinRead) {
    result = await callBuiltinRead(name, payload, {...executionOptions, workspace:workspaceHost.workspace});
  }
  else if (builtinWrite) {
    result = await callBuiltinWrite(name, payload, {...executionOptions, expectedScope:startupSession?.scope,
      workspace:workspaceHost.workspace, databasePath:workspaceHost.databasePath});
  }
  else result = await callBackend(name, payload, CATALOG, executionOptions);
  if (boundHttpImport && result?.error?.code === 'model_scope_mismatch' && result.applied === false) {
    // 工作台确认未执行后，显式参数与启动企业不符仍返回原宿主错误；库中批次归属错误沿用模型回包。
    try { assertImportArgumentsMatchOwner(name,payload,startupSession.scope); }
    catch (error) {
      if (error.code !== 'finance_memory_session_conflict') throw error;
      throw new ToolCallError(error.code,'finance_memory_session_invalid');
    }
  }
  if (selection?.failure && result?.ok) return selection.failure;
  if (accountQuery && (result?.ok || boundDirectory && result.scope === 'account_set')) {
    if (result.accountSetId !== startupSession.scope.accountSetId) throw new ToolCallError('model_scope_mismatch','结果不属于当前绑定账套。');
    if (boundDirectory) return boundAccountDirectory(result, args);
  }
  // 后端明确回报未实现时，同样升级为工具错误，避免“成功返回 not_implemented”。
  if (result && typeof result === "object" && result.not_implemented === true) {
    throw new ToolCallError("not_implemented", "not_implemented", { tool: spec.name });
  }
  // HTTP 已校验完整运行时目录。按本工作区的发现设置生成实际记录和返回的目录。
  if (name === "finance_query_catalog" && catalogView.canonicalQueryCatalog && result.ok && result.catalog) {
    return {
      ...result,
      catalog: {...result.catalog, available: CANONICAL_QUERY_NODES},
      projection: {...result.projection, availableCount: CANONICAL_QUERY_NODES.length},
    };
  }
  return result;
}

// 方法内的原生调用与普通 tools/call 共用入口，不能因外层工具名改变而略过凭证留证/身份核查。
async function executeRecordedTool(name,args={},onReference,executionOptions={}){
 let reference,observedTarget,observationStartedAt,calculationSessionBinding;
 const result=await withFinanceCall({tool:name,nativeVoucherGuard:['voucher_create','voucher_post'].includes(name),args,validate:async()=>{
  reference=currentFinanceCall();onReference?.(reference);await preflightTool(name,args);
  if(name==='finance_calculation_run')calculationSessionBinding=resolveBusinessSessionBinding();
  if(MODEL_PLAIN_TOOL_NAMES.includes(name)&&process.env.FINANCE_DATABASE_PATH&&Number.isSafeInteger(args.accountSetId)&&/^202[67]-\d{2}$/.test(args.period??'')){
   try{observationStartedAt=new Date().toISOString();observedTarget=resolveDirectFinanceTarget({accountSetId:args.accountSetId,period:args.period});}catch{/* 无法观察身份时不升级为已核范围。 */}
  }
 }},async()=>{
  const value=await callTool(name,args,executionOptions);
  if(calculationSessionBinding){try{
   const after=resolveBusinessSessionBinding();
   if(after&&JSON.stringify(after.scope)===JSON.stringify(calculationSessionBinding.scope))annotateFinanceCall({scope:after.scope,configuredTarget:{databasePath:after.dbPath,accountSetId:after.scope.accountSetId,period:after.scope.period,bindingOrigin:'existing_database_identity'}});
   else calculationSessionBinding=null;
  }catch{calculationSessionBinding=null;}}
  if(observedTarget){try{
   const after=resolveDirectFinanceTarget({accountSetId:observedTarget.scope.accountSetId,period:observedTarget.scope.period}),operationId=currentFinanceCall()?.metadata.nativeOperationId;
   if(name==='voucher_create'&&(!args.operationId||args.operationId===operationId)&&JSON.stringify(after.scope)===JSON.stringify(observedTarget.scope)&&nativeVoucherObservation(after,{operationId,voucherId:value?.projection?.voucherId,startedAt:observationStartedAt}))annotateFinanceCall({scope:after.scope,nativeOperationId:operationId,configuredTarget:{databasePath:after.dbPath,accountSetId:after.scope.accountSetId,period:after.scope.period,bindingOrigin:'native_voucher_operation_and_database_identity'}});
  }catch{/* 写入结果不因留证不足变成可安全重试。 */}}
  if(MODEL_WRITE_TOOL_NAMES.includes(name)&&value?.ok===true&&value.applied===true){
   // 已获准的原生写入自动刷新对应企业目录；同步失败不改写已发生的原生结果。
   try{
    const {refreshBusinessMemoryAfterNativeWrite}=await loadFinanceMcpService();
    const refresh=await refreshBusinessMemoryAfterNativeWrite(args);
    if(refresh)annotateFinanceCall({businessMemoryRefresh:refresh});
   }catch{annotateFinanceCall({businessMemoryRefresh:{status:'refresh_required'}});}
  }
  return value;
 });
 let memoryRefresh;
 const completedCalculation=name==='finance_calculation_run'&&result?.status==='executed'&&calculationSessionBinding;
 const completedMethod=name==='finance_method_run'&&result?.status==='executed'&&result?.execution?.kind==='script';
 if(completedCalculation||completedMethod){
  // end.json已经完整落盘后才扫描本次生产记录；索引失败不改变脚本已执行的结果。
  try{
   const target=completedCalculation?{accountSetId:calculationSessionBinding.scope.accountSetId,period:calculationSessionBinding.scope.period}:args.target;
   await prepareBusinessMemory({target});memoryRefresh={status:'refreshed',executionRetryable:false};
  }catch{memoryRefresh={status:'refresh_required',executionRetryable:false};}
 }
 return {result,reference,memoryRefresh};
}

// ------------------------------------------------------------------ 协议传输
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const ok = (id, result) => send({ jsonrpc: "2.0", id, result });
const err = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

/** 失败统一返回结构化内容 + isError: true。 */
function errorResult(e, name, args) {
  if (DIRECT_TOOL_NAMES.has(name)) {
    const nextSteps = directRecovery(name, {code: e?.code, args});
    if (nextSteps.length) {
      e = new ToolCallError(e.code, e.message, {...(e.details ?? {}), nextSteps});
    }
  }
  const payload = { error: e?.code || "tool_error", message: typeof e?.message === "string" && e.message ? e.message : "tool_error" };
  if (e?.tool) payload.tool = e.tool;
  if (e?.details !== undefined && e?.details !== null) payload.details = e.details;
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload, isError: true };
}
function transportFailureResult(failure) {
  const payload = {
    error: failure.error.code,
    messageKey: failure.error.messageKey,
    retriable: failure.retriable,
    outcome: failure.outcome,
  };
  if (failure.writeOutcome) payload.writeOutcome = failure.writeOutcome;
  if (failure.retryBlockedBy) payload.retryBlockedBy = failure.retryBlockedBy;
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], structuredContent: payload, isError: true };
}

/** 模型信封结果：text 与 structuredContent 都只包含已校验的信封；ok=false → isError。 */
function envelopeResult(envelope) {
  const result = {
    content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }],
    structuredContent: envelope,
  };
  if (envelope.ok === false) result.isError = true;
  return result;
}

rl.on("line", async (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") {
    return err(msg && typeof msg === "object" && ["string", "number"].includes(typeof msg.id) ? msg.id : null,
      -32600, "invalid_request");
  }
  const { id, method, params } = msg;

  if (method === "initialize") {
    return ok(id, {
      protocolVersion: PROTOCOL,
      capabilities: { tools: {}, resources: {} },
      serverInfo: SERVER,
      instructions: FINANCE_MCP_DISCOVERY
    });
  }
  if (method === "notifications/initialized" || method?.startsWith("notifications/")) return;
  if (method === "ping") return ok(id, {});
  if (method === "tools/list") return ok(id, { tools: LISTED_TOOLS.map(listedTool) });
  if (method === "tools/call") {
    let callReference,memoryRefresh;
    const withReference=result=>callReference?{...result,_meta:{...(result?._meta??{}),financeCall:{callId:callReference.callId},...(memoryRefresh?{financeMemory:memoryRefresh}:{})}}:result;
    try {
      const executed=await executeRecordedTool(params?.name??'unknown',params?.arguments??{},reference=>{callReference=reference;}),result=executed.result;memoryRefresh=executed.memoryRefresh;
      if (params?.name === "finance_query_catalog" || isModelEnvelope(result)) {
        // 防御性重校：只把不过的固定失败码交给模型，绝不透传未校验对象。
        const checked = validateModelEnvelope(result, catalogView);
        if (!checked.ok) {
          const failure = checked.failure;
          // 信封校验失败本身无法证明写未发生：按写场景保守处理。
          const conservative = transportFailureResult({
            ...failure, retriable: false, writeOutcome: "unknown", retryBlockedBy: "write_outcome_unknown",
          });
          return ok(id, withReference(conservative));
        }
        return ok(id, withReference(envelopeResult(checked.envelope)));
      }
      const compactContract=params?.name==='finance_record_contract'&&['baseline','prebook'].includes(params?.arguments?.recordType);
      const text=compactContract?JSON.stringify(result):JSON.stringify(result,null,2);
      const failed=['failed','unknown'].includes(result?.status)||params?.name==='finance_rules'&&result?.status==='unavailable';
      return ok(id, withReference({content:[{type:'text',text}],...((DIRECT_TOOL_NAMES.has(params?.name))?{structuredContent:result,...(failed?{isError:true}:{})}:{})}));
    } catch (e) {
      if (e instanceof ModelTransportError) return ok(id, withReference(transportFailureResult(e.failure)));
      if(e?.code==='finance_call_recording_failed')return ok(id,withReference({isError:true,content:[{type:'text',text:JSON.stringify({code:e.code,writeOutcome:'unknown',retryable:false,executionCompleted:e.executionCompleted===true})}]}));
      if (e instanceof BackendError || e instanceof ToolCallError) return ok(id, withReference(errorResult(e, params?.name, params?.arguments)));
      return ok(id, withReference(errorResult(new ToolCallError("tool_error", "tool_error"))));
    }
  }
  if (method === "resources/list") {
    try {
      return ok(id, { resources: (focusedSkills ? primaryResources : listSkillFiles()).map((uri) => ({
        uri: `skill://${uri}`, name: uri, mimeType: "text/markdown"
      })) });
    } catch { return err(id, -32002, "skill_not_found"); }
  }
  if (method === "resources/read") {
    const uri = String(params?.uri || "").replace(/^skill:\/\//, "");
    // 失败只回固定文案：不四显请求路径或原始异常。
    try {
      const location = skillLocation(uri);
      return ok(id,{contents:[{uri:params?.uri,mimeType:"text/markdown",text:readSkill(location),
        ...(location.resolvedResource && {_meta:{resolvedResource:location.resolvedResource}})}]});
    }
    catch { return err(id, -32002, "skill_not_found"); }
  }
  if (method === "prompts/list") return ok(id, { prompts: [] });
  if (id !== undefined) return err(id, -32601, "method_not_found");
});

if (process.env.FINANCE_MCP_DEBUG) {
  console.error("finance-mcp backend:", JSON.stringify(backendInfo()));
}
