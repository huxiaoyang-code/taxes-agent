// 本机进程索引只保存固定技术字段，业务回执仍由财税调用审计保存。
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const callRef = /^\d{8}T\d{9}Z_[a-f0-9-]{36}$/;
const toolName = /^[a-z][a-z0-9_]{0,95}$/;
const hosts = new Set(['claude-code', 'pi', 'dsh', 'zcode', 'quarter']);
const phases = new Set(['handshake', 'rpc', 'tool', 'call_recorded', 'call_finished', 'handler_finished', 'response_queued', 'initialized']);
const handshakes = new Set(['initialize', 'notifications/initialized']);
const methods = new Set([...handshakes, 'tools/call', 'ping', 'tools/list', 'resources/list', 'resources/read', 'prompts/list']);
const callStates = new Set(['returned', 'failed', 'unknown', 'rejected', 'tool_error']);
const stderrCategories = new Set(['none', 'node_fatal_error', 'node_module_not_found', 'host_binding_error', 'other']);
const safeUuid = value => typeof value === 'string' && uuid.test(value) ? value : null;
const now = () => new Date().toISOString();
const stageOf = method => handshakes.has(method) ? 'handshake' : method === 'tools/call' ? 'tool' : 'rpc';

function ordinaryDirectories(path) {
  for (let current = path; ; current = dirname(current)) {
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw Error('finance_trace_directory_invalid');
    if (current === dirname(current)) return;
  }
}

function readTraceFile(path, maxBytes) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw Error('finance_trace_file_invalid');
  const fd = openSync(path, 'r');
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > maxBytes) throw Error('finance_trace_file_invalid');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

function workspaceTrace(configPath) {
  if (!isAbsolute(configPath ?? '') || basename(configPath) !== 'business-session.json' || basename(dirname(configPath)) !== '.finance') return null;
  const finance = dirname(configPath);
  ordinaryDirectories(finance);
  if (!lstatSync(finance, { throwIfNoEntry: false })) return null;
  let host;
  try { host = JSON.parse(readTraceFile(join(finance, 'host.json'), 1024 * 1024))?.host; } catch { /* 绑定校验仍由服务本身执行。 */ }
  return {root:join(finance, 'mcp-processes'), host};
}

export function startProcessTrace(env) {
  try {
    const workspace = env.FINANCE_TRACE_HOST === 'quarter' ? null : workspaceTrace(env.FINANCE_BUSINESS_SESSION);
    const audit = env.FINANCE_AUDIT_DIR || (isAbsolute(env.FINANCE_DATABASE_PATH ?? '') ? join(dirname(env.FINANCE_DATABASE_PATH), 'finance-call-records') : null);
    const root = workspace?.root ?? (audit && isAbsolute(audit) ? join(audit, 'mcp-processes') : null);
    if (!root) return null;
    ordinaryDirectories(root);
    mkdirSync(root, { recursive:true, mode:0o700 });
    const sessionId = randomUUID(), directory = join(root, sessionId);
    mkdirSync(directory, { mode:0o700 });
    const host = workspace?.host ?? env.FINANCE_TRACE_HOST;
    return {
      sessionId, directory, host:hosts.has(host) ? host : 'direct',
      hostSessionId:safeUuid(env.FINANCE_CLAUDE_LAUNCH_ID), startedAt:now(), supervisorPid:process.pid,
    };
  } catch { return null; }
}

export function writeProcessTrace(trace, file, data) {
  if (!trace) return;
  try {
    writeFileSync(join(trace.directory, file), JSON.stringify(data)+'\n', { flag:'wx', mode:0o600 });
  } catch { /* 追溯写失败不影响已配置的工具服务。 */ }
}

function requestId(value) {
  if (Number.isSafeInteger(value) || safeUuid(value)) return value;
  // 客户端可使用任意字符串作请求 ID，保留可匹配摘要，避免把其中原文写入日志。
  return typeof value === 'string' ? 'sha256:'+createHash('sha256').update(value).digest('hex') : null;
}
const auditOperationId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._:-]{0,63}$/i.test(value) ? requestId(value) : null;
const recordedIdentifier = value => safeUuid(value) || (typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value) ? value : null);

export function createRequestTrace(env = process.env) {
  const directory = env.FINANCE_MCP_TRACE_DIRECTORY;
  const sessionId = directory && safeUuid(basename(directory));
  if (!sessionId || !isAbsolute(directory)) return null;
  let fd;
  try {
    ordinaryDirectories(directory);
    const launch = JSON.parse(readTraceFile(join(directory, 'start.json'), 4096));
    if (launch.sessionId !== sessionId || launch.supervisorPid !== process.ppid) return null;
    fd = openSync(join(directory, 'requests.jsonl'),'wx',0o600);
  } catch { return null; }
  process.once('exit', ()=>{try { closeSync(fd); } catch { /* 退出时只做本机清理。 */ }});
  function event(details) {
    try { appendFileSync(fd, JSON.stringify({time:now(), ...details})+'\n'); }
    catch { /* 追溯写失败不改变业务结果。 */ }
  }
  event({phase:'server_ready'});
  let sequence = 0;
  return (method, id, knownTool, proposedOperationId) => {
    if (!methods.has(method)) return null;
    const seq = ++sequence;
    const identity = {seq, requestId:requestId(id), method, ...(knownTool ? {tool:knownTool} : {})};
    event({...identity, phase:stageOf(method), ...(method === 'tools/call' && {operationId:auditOperationId(proposedOperationId)})});
    return {
      sessionId,
      requestId:identity.requestId,
      linked:callId=>event({...identity, phase:'call_recorded', callId}),
      finished:({callId, nativeOperationId, status, writeOutcome})=>event({...identity, phase:'call_finished', callId,
        nativeOperationId:auditOperationId(nativeOperationId), callStatus:status, ...(writeOutcome === 'unknown' && {writeOutcome})}),
      responded:()=>event({...identity, phase:'response_queued'}),
      initialized:()=>event({...identity, phase:'initialized'}),
      handled:()=>event({...identity, phase:'handler_finished'}),
    };
  };
}

function readRequests(directory) {
  const raw = readTraceFile(join(directory, 'requests.jsonl'), 32*1024*1024);
  const requests = new Map();
  let lastPhase = 'startup', lastStage = 'startup';
  // 进程硬退出时末行可能只写了一部分。仅采用完成且结构可读取的记录。
  const lines = raw?.split('\n') ?? [];
  lines.pop();
  for (const line of lines) {
    let value;
    try { value = JSON.parse(line); } catch { continue; }
    if (value?.phase === 'server_ready') { lastPhase = 'server_ready'; continue; }
    if (!Number.isSafeInteger(value?.seq) || !phases.has(value.phase) || !methods.has(value.method) || !Number.isFinite(Date.parse(value.time))) continue;
    lastPhase = value.phase;
    lastStage = stageOf(value.method);
    const prior = requests.get(value.seq);
    const id = value.requestId;
    requests.set(value.seq, {
      ...prior, seq:value.seq,
      requestId:Number.isSafeInteger(id) ? id : recordedIdentifier(id),
      method:value.method, phase:value.phase, time:value.time, startedAt:prior?.startedAt ?? value.time,
      ...(typeof value.tool === 'string' && toolName.test(value.tool) && {tool:value.tool}),
      ...(typeof value.callId === 'string' && callRef.test(value.callId) && {callId:value.callId}),
      ...('operationId' in value && {requestedOperationId:recordedIdentifier(value.operationId)}),
      ...('nativeOperationId' in value && {nativeOperationId:recordedIdentifier(value.nativeOperationId)}),
      ...(callStates.has(value.callStatus) && {callStatus:value.callStatus}),
      ...(value.writeOutcome === 'unknown' && {writeOutcome:value.writeOutcome}),
    });
  }
  return {lastPhase, lastStage, requests:[...requests.values()].reverse()};
}

export function queryProcessTracing({workspace, auditDir, sessionId, callId, tool, limit = 50} = {}) {
  if (Boolean(workspace) === Boolean(auditDir) || (sessionId !== undefined && !safeUuid(sessionId)) ||
    (callId !== undefined && !callRef.test(callId)) || (tool !== undefined && !toolName.test(tool)) ||
    !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw Error('finance_trace_arguments_invalid');
  const root = workspace ? join(resolve(workspace), '.finance', 'mcp-processes') : join(resolve(auditDir), 'mcp-processes');
  ordinaryDirectories(root);
  const sessions = [];
  if (lstatSync(root,{throwIfNoEntry:false})) {
    for (const entry of readdirSync(root,{withFileTypes:true})) {
      if (!entry.isDirectory() || !safeUuid(entry.name)) continue;
      const directory = join(root, entry.name);
      try {
        ordinaryDirectories(directory);
        const start = JSON.parse(readTraceFile(join(directory, 'start.json'), 4096) ?? 'null');
        if (!start || start.sessionId !== entry.name || !Number.isFinite(Date.parse(start.startedAt))) continue;
        const hostSessionId = safeUuid(start.hostSessionId);
        if (sessionId && sessionId !== entry.name && sessionId !== hostSessionId) continue;
        const pid = JSON.parse(readTraceFile(join(directory, 'child.json'), 1024) ?? 'null')?.pid;
        const exit = JSON.parse(readTraceFile(join(directory, 'exit.json'), 4096) ?? 'null');
        const {lastPhase, lastStage, requests} = readRequests(directory);
        const matches = requests.filter(item => (!callId || item.callId === callId) && (!tool || item.tool === tool));
        if ((callId || tool) && !matches.length) continue;
        const verifiedExit = exit && ['abnormal_exit','spawn_failed','exited'].includes(exit.status) && Number.isFinite(Date.parse(exit.finishedAt));
        sessions.push({
          sessionId:entry.name, hostSessionId, host:hosts.has(start.host) ? start.host : 'direct',
          startedAt:start.startedAt, supervisorPid:Number.isSafeInteger(start.supervisorPid) ? start.supervisorPid : null,
          pid:Number.isSafeInteger(pid) ? pid : null, lastPhase, lastStage,
          exit:verifiedExit ? {
            status:exit.status, finishedAt:exit.finishedAt, code:Number.isSafeInteger(exit.code)?exit.code:null,
            signal:typeof exit.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(exit.signal)?exit.signal:null,
            stderr:{
              bytes:Number.isSafeInteger(exit.stderr?.bytes)?exit.stderr.bytes:null,
              category:stderrCategories.has(exit.stderr?.category)?exit.stderr.category:null,
            },
          } : {status:'unknown'},
          requests:matches.slice(0,limit).map(item=>item.method === 'tools/call' ? {callStatus:'unknown',...item} : item),
          requestCount:matches.length,
        });
      } catch { /* 单个损坏或并发创建的会话不阻断同目录的其他查询。 */ }
    }
  }
  sessions.sort((a,b)=>b.startedAt.localeCompare(a.startedAt));
  return {version:'finance-mcp-process-index/1', total:sessions.length, sessions:sessions.slice(0,limit)};
}
