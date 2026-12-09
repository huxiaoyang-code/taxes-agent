#!/usr/bin/env node
/**
 * 中国财税 Agent 的 direct stdio 服务，由 server.mjs 拉起。
 *
 * direct-tool-catalog.mjs 选择可发现、可调用的工具。每次 tools/call 通过
 * withFinanceCall 记录输入与结果，执行前校验工具合同和会话绑定。
 * 技能从随包资源读取。DIRECT_TOOL_NAMES 经工作台内部门面调用本机业务。
 * 启用内置后端且工作区匹配时，finance_query_catalog 在本进程执行。
 * 其余可调用的账务工具经 backend.mjs 请求 FINANCE_API_BASE 的模型投影接口。
 */
import { createInterface } from "node:readline";
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, openSync, closeSync, fstatSync, lstatSync, readSync, realpathSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve, isAbsolute, posix } from "node:path";
import { callBackend, callBuiltinQueryCatalog, backendInfo, BackendError, ModelTransportError } from "./backend.mjs";
import { CANONICAL_QUERY_NODES, isModelEnvelope, validateModelEnvelope } from "./finance-model-transport.mjs";
import { TOOL_BY_NAME, validateArgs, ToolCallError, MODEL_PLAIN_TOOL_NAMES, MODEL_WRITE_TOOL_NAMES } from "./tools.mjs";
import { LEGACY_IMPORT_SLOTS, assertLegacyImportSlots, decodeLegacyImportCsv, loadFinanceMcpService } from '../../../../06-workbench/server/finance-mcp-facade.mjs';
import {listDirectTools,directTools} from './direct-tool-catalog.mjs';
import {FINANCE_MCP_DISCOVERY} from '../../hosts/shared/task-routing.mjs';
import {DIRECT_TOOL_NAMES} from './direct-tools.mjs';
import {skillMetadata} from './skill-metadata.mjs';
import {directRecovery,directErrorCode,directSchemaDiagnostics,directInterpretationDiagnostics,voucherCorrectionDiagnostics,DIRECT_MATERIAL_DIAGNOSTIC_TOOLS} from './direct-recovery.mjs';
import {createRequestTrace} from './process-trace.mjs';

const {
  validateSchemaValue, callDirectFinanceTool, getFinanceSummarySafeDiagnostics,
  PREBOOK_INPUT_SCHEMA, PREBOOK_REPLIES_SCHEMA, BASELINE_OBSERVATIONS_SCHEMA,
  validateDirectInput,
  withFinanceCall, currentFinanceCall, annotateFinanceCall, hasDomainManagedSources,
  resolveDirectFinanceTarget, nativeVoucherObservation,
  PLUGIN_SKILL_FILES, MOVED_SKILL_REFERENCES,
  assertBusinessSessionToolTarget, resolveBusinessSessionBinding, prepareBusinessMemory,
  needsBoundQuery, retainDirectMethodProjection,
} = await loadFinanceMcpService();

// 当前服务接受 direct。未设置 profile 时也使用该工具面。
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

// 内置查询目录要求进程与工作区都选中 builtin，且后端地址、账库、会话一致，未配置令牌。
async function workspaceUsesBuiltinBackend(env) {
  if (env.FINANCE_MODEL_BACKEND !== 'builtin' || !env.FINANCE_API_BASE || env.FINANCE_API_TOKEN) return false;
  if (!isAbsolute(env.FINANCE_BUSINESS_SESSION ?? '') || !isAbsolute(env.FINANCE_DATABASE_PATH ?? '')) return false;
  const workspace = dirname(dirname(env.FINANCE_BUSINESS_SESSION));
  if (!existsSync(join(workspace, '.finance', 'host.json'))) return false;
  const {loadBusinessHost} = await import('../../hosts/shared/business-session-binding.mjs');
  const config = loadBusinessHost(workspace, {builtinOnly:true});
  if (!config) return false;
  const {mcpEnv} = config;
  return !mcpEnv.FINANCE_API_TOKEN
    && mcpEnv.FINANCE_API_BASE === env.FINANCE_API_BASE
    && sameHostPath(config.workspace, workspace)
    && sameHostPath(mcpEnv.FINANCE_BUSINESS_SESSION, env.FINANCE_BUSINESS_SESSION)
    && sameHostPath(config.databasePath, mcpEnv.FINANCE_DATABASE_PATH)
    && sameHostPath(mcpEnv.FINANCE_DATABASE_PATH, env.FINANCE_DATABASE_PATH);
}
const builtinModelBackend = await workspaceUsesBuiltinBackend(process.env);
// 四宿主在生成配置时尚未选择账套。MCP 启动后以已核实的会话统一定位本次调用和会计交接。
if(process.env.FINANCE_AUDIT_MODE==='bound_account'&&process.env.FINANCE_BUSINESS_SESSION&&existsSync(process.env.FINANCE_BUSINESS_SESSION)){
  const {loadBoundBusinessSession}=await import('../../hosts/shared/business-session.mjs');
  const workspace=dirname(dirname(process.env.FINANCE_BUSINESS_SESSION));
  const bound=loadBoundBusinessSession(workspace,{previousInstallation:process.env.FINANCE_MODEL_BACKEND==='builtin' && !builtinModelBackend});
  if(!sameHostPath(bound.path,process.env.FINANCE_BUSINESS_SESSION)||!sameHostPath(bound.session.databasePath,process.env.FINANCE_DATABASE_PATH))throw Error('host_business_binding_mismatch');
  process.env.FINANCE_AUDIT_DIR=bound.session.auditDir;
}
const reviewOnly=process.env.FINANCE_DIRECT_ROLE==='delivery_reviewer';
if(process.env.FINANCE_DIRECT_ROLE&&!reviewOnly)throw Error('finance_direct_role_invalid');
if(reviewOnly&&!process.env.FINANCE_BUSINESS_SESSION)throw Error('finance_delivery_session_required');
const reviewTools=new Set(['finance_period_review','finance_query','finance_query_catalog','finance_report_trace']);
const availableForRole=tool=>!reviewOnly||reviewTools.has(tool.name);
const LISTED_TOOLS = listDirectTools(process.env.FINANCE_QUERY_DISCOVERY).filter(availableForRole);
const catalogView = {canonicalQueryCatalog: process.env.FINANCE_QUERY_DISCOVERY === 'canonical'};
const CALLABLE_TOOL_NAMES = new Set(directTools.filter(availableForRole).map(t => t.name));

// Claude Code 会过滤根带组合关键字的工具。恒真的 if 使 then 中的原约束仍对整个参数对象生效。
// tools/list 调整 schema 的表达形式，tools/call 及嵌套调用按 TOOL_BY_NAME 校验。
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
/** 两个旧账入口公用本机 CSV 文件名检查；文本再交领域层核对对应资料槽。 */
function readPathTexts(args) {
  assertLegacyImportSlots(args.paths);
  const texts = { ...(args.texts || {}) };
  const encoding = args.encoding || "utf-8", sources = {};
  for (const key of LEGACY_IMPORT_SLOTS) {
    const p = args.paths[key];
    if (p === undefined || p === null || p === "") continue;
    if (Object.hasOwn(texts,key) && texts[key] != null) {
      throw new ToolCallError('legacy_import_input_conflict', '同一个旧账资料槽只能提供一种来源。');
    }
    if (typeof p === "string" && /\.read-plan(?:\.[a-f0-9]{64})?\.json[. ]*$/iu.test(basename(p))) {
      throw new ToolCallError('source_read_plan_import_unavailable', '当前旧账导入需要原格式 CSV，请选择账务 CSV 文件。');
    }
    if (typeof p !== "string" || !/^[^:]+\.csv$/iu.test(basename(p))) {
      throw new ToolCallError('legacy_import_csv_invalid', '请为旧账资料选择扩展名为 .csv 的文件。');
    }
    const bytes = readFileSync(p);
    texts[key] = decodeLegacyImportCsv(bytes,encoding,key);
    if (key === 'openings' || key === 'vouchers') sources[key] = {
      path: resolve(p), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }
  return { texts, sources };
}

function preflightTool(name,args={}) {
  const spec = TOOL_BY_NAME.get(name);
  if (!spec) throw new ToolCallError("unknown_tool", "unknown_tool");
  if (!CALLABLE_TOOL_NAMES.has(name)) throw new ToolCallError('tool_not_available', 'tool_not_available');
  if(reviewOnly&&name==='finance_period_review'&&!args?.delivery)throw new ToolCallError('invalid_arguments','invalid_arguments');

  // 参数校验失败时仅返回合同字段和固定诊断。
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
  const memoryScopeTools=new Set(['finance_memory_prepare','finance_company_context','finance_method_read','finance_case_search','finance_memory_propose','finance_method_run']);
  const allowHistoricalPeriod=!memoryScopeTools.has(name)&&!MODEL_WRITE_TOOL_NAMES.includes(name)&&(MODEL_PLAIN_TOOL_NAMES.includes(name)||spec.annotations?.readOnlyHint===true||(name==='finance_period_review'&&!args?.delivery));
  try{assertBusinessSessionToolTarget(name,args,{allowHistoricalPeriod});}catch(error){throw new ToolCallError(/^finance_memory_[a-z0-9_]+$/.test(error?.code)?error.code:'finance_memory_session_invalid','finance_memory_session_invalid');}
  return spec;
}
async function callTool(name, args = {}, executionOptions={}) {
  const spec=preflightTool(name,args);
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
      throw new ToolCallError(DIRECT_MATERIAL_DIAGNOSTIC_TOOLS.has(name)?directErrorCode(error?.code):/^(finance|agency|report_trace)_[a-z0-9_]+$/.test(error?.code)||['voucher_not_found','account_set_not_found'].includes(error?.code)?error.code:'finance_direct_call_failed','finance_direct_call_failed',details);
    }
  }

  // ---- 纯本地资源工具（只读本机 skill 文件；不是业务原文通道）----
  if (name === "skills_list") return listSkills(args.view);
  if (name === "skills_read") {
    const location = skillLocation(args.resource);
    return {resource:args.resource, ...(location.resolvedResource && {resolvedResource:location.resolvedResource}), markdown:readSkill(location)};
  }
  // 按本机绑定核对账务查询的范围，再准备待分派参数。
  const payload = { ...args };
  const scopedView = needsBoundQuery(name,args);
  if (scopedView || (name === 'finance_query' && args.nodeId === 'voucher.detail')) {
    const binding = resolveBusinessSessionBinding();
    if (!binding && scopedView) throw new ToolCallError('query_session_required','先绑定本机账套与期间，再读取逐笔索引或核对明细。');
    if (binding) {
      if (Number(payload.accountSetId) !== binding.scope.accountSetId) throw new ToolCallError('finance_memory_session_conflict','finance_memory_session_conflict');
      payload.accountSetId = binding.scope.accountSetId;
      if (args.nodeId === 'voucher.detail' && payload.period === undefined) payload.period = binding.scope.period;
      executionOptions = {...executionOptions,expectedScope:binding.scope};
    }
  }
  // 路径形式的旧账输入由 MCP 读取 CSV，两种导入均默认预检。
  if (name === "legacy_book_import" || name === "book_import_incremental") {
    if (args.paths && typeof args.paths === "object") {
      try {
        const { texts, sources } = readPathTexts(args);
        payload.texts = texts;
        if (Object.keys(sources).length) executionOptions = { ...executionOptions, legacyImportPathSources: sources };
        delete payload.paths;
      } catch (error) {
        if (error instanceof ToolCallError) throw error;
        if (error?.code === 'source_read_plan_import_unavailable' || error?.code === 'legacy_import_csv_invalid') {
          throw new ToolCallError(error.code, error.message);
        }
        // 不回显路径、文件名或原始异常。
        throw new ToolCallError("path_read_failed", "path_read_failed");
      }
    }
    // 默认预检；只有显式 dryRun=false 才落库。
    payload.dryRun = args.dryRun === false ? false : true;
  }

  // 正式更正现场的账务查询和写入随请求核对工作台的实际账套身份。
  if (process.env.FINANCE_CORRECTION_SOURCE_DIGEST
      && MODEL_PLAIN_TOOL_NAMES.includes(name) && payload.accountSetId !== undefined) {
    const binding = resolveBusinessSessionBinding();
    if (!binding || Number(payload.accountSetId) !== binding.scope.accountSetId) {
      throw new ToolCallError('finance_memory_session_conflict','finance_memory_session_conflict');
    }
    // 更正在本机账库执行，账簿及报表则经 HTTP 读取。两条路径须由后端核对同一企业和库实例。
    payload.accountSetId = binding.scope.accountSetId;
    executionOptions = { ...executionOptions, expectedScope: binding.scope };
  }
  const result = builtinModelBackend && name === 'finance_query_catalog'
    ? await callBuiltinQueryCatalog(payload, executionOptions)
    : await callBackend(name, payload, CATALOG, executionOptions);
  // 后端明确回报未实现时，同样升级为工具错误，避免“成功返回 not_implemented”。
  if (result && typeof result === "object" && result.not_implemented === true) {
    throw new ToolCallError("not_implemented", "not_implemented", { tool: spec.name });
  }
  // 内置和 HTTP 的目录均已通过信封校验，再按工作区的发现设置生成回执。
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
function legacyImportInputForAudit(name, args) {
 if(!['legacy_book_import','book_import_incremental'].includes(name)||!args||!Object.hasOwn(args,'files'))return args;
 const files={};
 for(const slot of LEGACY_IMPORT_SLOTS){
  const encoded=args.files?.[slot];
  if(typeof encoded==='string')files[slot]={encodedLength:encoded.length,
   submittedBase64Sha256:createHash('sha256').update(encoded).digest('hex')};
 }
 return {...args,files};
}

async function executeRecordedTool(name,args={},onReference,executionOptions={},transportTrace){
 let reference,observedTarget,observationStartedAt,calculationSessionBinding;
 const result=await withFinanceCall({tool:name,nativeVoucherGuard:['voucher_create','voucher_post'].includes(name),args:legacyImportInputForAudit(name,args),transportTrace,validate:()=>{
  reference=currentFinanceCall();onReference?.(reference);preflightTool(name,args);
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
const traceRequest = createRequestTrace();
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
    const trace = traceRequest?.(method, id);
    const sent = ok(id, {
      protocolVersion: PROTOCOL,
      capabilities: { tools: {}, resources: {} },
      serverInfo: SERVER,
      instructions: FINANCE_MCP_DISCOVERY
    });
    trace?.responded();
    return sent;
  }
  if (method === "notifications/initialized") { traceRequest?.(method, id)?.initialized(); return; }
  if (method?.startsWith("notifications/")) return;
  if (method === "tools/call") {
    const trace = traceRequest?.(method, id, TOOL_BY_NAME.has(params?.name) ? params.name : undefined, params?.arguments?.operationId);
    let callReference,memoryRefresh;
    const withReference=result=>callReference?{...result,_meta:{...(result?._meta??{}),financeCall:{callId:callReference.callId},...(memoryRefresh?{financeMemory:memoryRefresh}:{})}}:result;
    try {
      const executed=await executeRecordedTool(params?.name??'unknown',params?.arguments??{},reference=>{callReference=reference;},{},trace),result=executed.result;memoryRefresh=executed.memoryRefresh;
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
    } finally {
      trace?.handled();
    }
  }
  const trace=traceRequest?.(method,id);
  try { return callProtocolRpc(id,method,params); }
  finally { trace?.handled(); }
});

function callProtocolRpc(id,method,params) {
  if (method === "ping") return ok(id, {});
  if (method === "tools/list") return ok(id, { tools: LISTED_TOOLS.map(listedTool) });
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
}

if (process.env.FINANCE_MCP_DEBUG) {
  console.error("finance-mcp backend:", JSON.stringify(backendInfo()));
}
