// 季度终端只从已执行的建账回执选择企业。每个 stdio 从启动到退出固定一家账套和一个月。
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {businessHostConfig} from '../../05-reconstruction/codex/hosts/shared/business-session.mjs';
import {assertSameScope, prepareBoundBusinessSession, readHostJson, sessionPath} from '../../05-reconstruction/codex/hosts/shared/business-session-binding.mjs';
import {resolveDirectFinanceTarget} from '../server/direct-finance-target.mjs';
import {canonicalEnterpriseKey} from '../server/enterprise-identity.mjs';
import {readFinanceCall} from '../server/finance-call-chain.mjs';
import {queryOperation} from '../server/local-audit-storage.mjs';
import {plainRestorePath} from '../server/local-restore-control.mjs';
import {isProcessAlive} from '../server/local-batch-maintenance.mjs';
import {quarterPeriod} from '../server/quarter-workspace-config.mjs';
import {openWithoutCreating, readWorkspaceDatabaseBinding, verifyWorkspaceDatabasePath} from '../server/workspace-database-identity.mjs';
import {checkWorkbenchBinding} from '../server/workbench-endpoint-binding.mjs';

function reject(message) { throw new Error(message); }

// 非空目录一次发布，其他终端只能读到完整文件。竞争失败的一方不覆盖先到的记录。
function publish(directory, filename, data) {
  const parent = dirname(directory);
  plainRestorePath(parent, {directory:true});
  if (lstatSync(directory, {throwIfNoEntry:false})) return false;
  const stage = mkdtempSync(join(parent, '.quarter-'));
  const file = join(stage, filename);
  try {
    writeFileSync(file, JSON.stringify(data, null, 2) + '\n', {flag:'wx', mode:0o600, flush:true});
    try { renameSync(stage, directory); return true; }
    catch (error) { if (!lstatSync(directory, {throwIfNoEntry:false})) throw error; return false; }
  } finally {
    if (existsSync(file)) unlinkSync(file);
    if (existsSync(stage)) rmdirSync(stage);
  }
}

export function quarterHostConfig(config, workspace, apiBase) {
  const mcpEnv = {FINANCE_MCP_PROFILE:'direct', FINANCE_MODEL_BACKEND:'builtin', FINANCE_WORKSPACE:workspace,
    FINANCE_API_BASE:apiBase, FINANCE_DATABASE_PATH:config.databasePath, FINANCE_AUDIT_DIR:config.auditDir,
    FINANCE_SOURCE_ROOT:config.sourceRoot, FINANCE_BUSINESS_SESSION:sessionPath(workspace)};
  const host = {...businessHostConfig({host:'quarter', outputDir:workspace, repoRoot:config.productRoot,
    nodePath:process.execPath, databasePath:config.databasePath, auditDir:config.auditDir, mcpEnv}), quarterWorkspace:config.workspace};
  const dir = join(workspace, '.finance');
  publish(dir, 'host.json', host);
  plainRestorePath(dir, {directory:true});
  const saved = readHostJson(join(dir, 'host.json'));
  if (saved.version !== host.version || saved.host !== host.host || saved.quarterWorkspace !== host.quarterWorkspace || saved.repoRoot !== host.repoRoot ||
      saved.workspace !== host.workspace || saved.databasePath !== host.databasePath || saved.auditDir !== host.auditDir ||
      Object.keys(saved.mcpEnv??{}).length !== Object.keys(mcpEnv).length ||
      Object.entries(mcpEnv).some(([key,value])=>saved.mcpEnv?.[key]!==value)) reject('季度宿主配置与本次工作区不一致。');
  return host;
}

// 只有显式准备的空季度现场可首次建库。并发终端等待创建者登记身份，再普通打开这份库。
export async function prepareQuarterDatabase(config) {
  const {workspace, databasePath} = config, data = dirname(databasePath);
  const parent = join(workspace,'.finance','quarter-database-create');
  const deadline = Date.now()+20000;
  const creating = join(data,'.local-batch-create');
  for (let attempt = 1; ; attempt++) {
    const dir = join(parent,String(attempt));
    if (existsSync(dir)) {
      plainRestorePath(dir,{directory:true});
      const owner = readHostJson(join(dir,'owner.json'));
      while (!existsSync(join(dir,'finished')) && isProcessAlive(owner.pid)!==false &&
          (!readWorkspaceDatabaseBinding(workspace,databasePath) || existsSync(creating))) {
        if (Date.now()>=deadline) reject('本次工作区的账库仍在创建，请核实创建结果后再启动。');
        await delay(50);
      }
      continue;
    }
    const pin = readWorkspaceDatabaseBinding(workspace,databasePath);
    if (pin) {
      if (!existsSync(databasePath)) reject('原季度账库文件缺失，请恢复本次工作区已核实的文件。');
      verifyWorkspaceDatabasePath(workspace,databasePath,{remember:false});
      return {};
    }
    if (existsSync(databasePath)) return {}; // 旧季度工作区由工作台现库路径核实并登记。
    if (readdirSync(data).length || readdirSync(config.auditDir).some(name=>/^宿主-.*\.(?:json|log)$/.test(name))) {
      reject('已有季度工作记录，但原账库文件缺失，请核对原现场。');
    }
    mkdirSync(parent,{recursive:true});
    if (publish(dir,'owner.json',{pid:process.pid})) {
      return {create:true, finish:()=>writeFileSync(join(dir,'finished'),'',{flag:'wx',mode:0o600})};
    }
    attempt--; // 另一进程刚认领同一创建序号。
  }
}

const mayCreate = (tool, args) => tool === 'account_set_create' ||
  (['legacy_book_import','book_import_incremental'].includes(tool) && args.dryRun === false);

function creationEnterprise(tool, args) {
  const identity = tool === 'book_import_incremental' ? args.source : args.enterprise;
  return canonicalEnterpriseKey(identity?.enterpriseKey ?? identity?.enterprise_key);
}

function hasEnterprise(path, enterpriseKey) {
  if (!enterpriseKey) return false;
  const db = openWithoutCreating(path, true, 1000);
  try { return Boolean(db.prepare('SELECT 1 FROM import_enterprise_account_sets WHERE enterprise_key=?').get(enterpriseKey)); }
  finally { db.close(); }
}

// 同一现场可以开多个终端。在尚未确认账套时，仅首笔建账要跨终端互斥。
// 每次占用有独立目录；进程意外退出后不会删除、覆盖或误释放另一笔正在进行的建账。
function claimCreation(config, workerPid, key) {
  const parent = join(config.workspace, '.finance', 'quarter-create');
  mkdirSync(parent, {recursive:true});
  plainRestorePath(parent, {directory:true});
  for (let n = 1; ; n++) {
    const dir = join(parent, String(n));
    if (publish(dir, 'owner.json', {pid:process.pid, workerPid, enterpriseKey:key})) {
      return () => writeFileSync(join(dir, 'finished'), '', {flag:'wx', mode:0o600});
    }
    plainRestorePath(dir, {directory:true});
    if (existsSync(join(dir, 'finished'))) continue;
    const owner = readHostJson(join(dir, 'owner.json'));
    if (isProcessAlive(owner.pid) !== false || isProcessAlive(owner.workerPid) !== false) {
      reject('本季度工作区有建账调用正在进行，请核对该调用的回执后继续。');
    }
    // 前一调用中断时只能由原企业续核；不从现库发现或猜测账套编号。
    if (owner.enterpriseKey && owner.enterpriseKey !== key && hasEnterprise(config.databasePath,owner.enterpriseKey)) {
      reject('前次建账结果尚待核实，请按原企业与操作号核查，切换企业请使用新工作区。');
    }
  }
}

function accountReceipt(data, tool) {
  if (data?.ok !== true || data.applied !== true || data.tool !== tool ||
      data.operationCategory !== 'create' || data.scope !== 'result' || data.accountSetIdSource !== 'result' ||
      !Number.isSafeInteger(data.accountSetId) || data.accountSetId <= 0) return null;
  return data;
}

export async function connectQuarterLedger(config, {apiBase, env, connectionId}) {
  const {workspace, databasePath} = config;
  const accountDir = join(workspace, '.finance', 'quarter-account');
  const runtime = join(workspace, '.finance', 'quarter-connections', connectionId);
  const server = join(config.productRoot, '05-reconstruction/codex/mcp/finance-mcp/server.mjs');
  const clients = new Map();
  let selected, currentMonth, selectedCall, pending;

  // 从固定的调用号查原 MCP 记录，再用其操作号查询同一 SQLite 实例的原生提交回执。
  async function confirmedReceipt(callId) {
    let record;
    try { record = await readFinanceCall({auditDir:config.auditDir, callId}); }
    catch { reject('季度建账的原始调用回执缺失或无法核实，请核对本次工作区的调用记录。'); }
    const data = accountReceipt(record.output, record.tool);
    if (record.status !== 'returned' || record.integrity !== 'verified' || !record.end?.executionCompleted ||
        record.begin.configuredTarget?.databasePath !== databasePath || !record.end.nativeOperationId ||
        !mayCreate(record.tool, record.input) || !data) reject('季度建账的原始调用回执无法核实。');
    const file = verifyWorkspaceDatabasePath(workspace, databasePath);
    const db = openWithoutCreating(databasePath, true, 1000);
    let period;
    try {
      db.exec('BEGIN');
      const native = queryOperation(db, {databaseInstanceId:file.instanceId, operationId:record.end.nativeOperationId});
      const action = {account_set_create:'account_set.create', legacy_book_import:'import.legacy', book_import_incremental:'import.create'}[record.tool];
      if (native.state !== 'succeeded' || native.durability !== 'committed' ||
          native.receipt?.targets.accountSetId !== data.accountSetId ||
          !native.receipt.resultRefs?.some(ref => ref.type === 'account_set' && ref.id === data.accountSetId) ||
          db.prepare('SELECT action FROM audit_events WHERE event_id=?').get(native.receipt.eventId)?.action !== action) {
        reject('当前账库无法核实本次建账的原生提交回执。');
      }
      period = db.prepare('SELECT start_period FROM account_sets WHERE id=?').get(data.accountSetId)?.start_period;
    } finally { db.close(); }
    if (!quarterPeriod(period) || (record.tool === 'account_set_create' && period !== data.projection?.startPeriod)) {
      reject('建账回执的起始月份与本次季度授权不一致。');
    }
    const {scope} = resolveDirectFinanceTarget({accountSetId:data.accountSetId, period}, databasePath, {busyTimeoutMs:1000});
    if (scope.enterpriseKey !== creationEnterprise(record.tool, record.input) || scope.databaseInstanceId !== file.instanceId) {
      reject('建账回执与本次企业或账库实例不一致。');
    }
    return scope;
  }

  async function readSelection() {
    if (!lstatSync(accountDir, {throwIfNoEntry:false})) {
      if (selected) reject('季度账套绑定缺失，请核对原工作区。');
      return null;
    }
    plainRestorePath(accountDir, {directory:true});
    const receipt = readHostJson(join(accountDir, 'receipt.json'));
    if (receipt.version !== 1 || typeof receipt.callId !== 'string') reject('季度建账回执无效。');
    if (selectedCall && selectedCall !== receipt.callId) reject('季度建账回执与本次启动时的选择不一致。');
    if (!selected) {
      selected = await confirmedReceipt(receipt.callId);
      selectedCall = receipt.callId;
    }
    if (receipt.accountSetId !== selected.accountSetId || receipt.enterpriseKey !== selected.enterpriseKey ||
        receipt.databaseInstanceId !== selected.databaseInstanceId) reject('季度账套与原建账回执不一致。');
    const file = verifyWorkspaceDatabasePath(workspace, databasePath, {expectedInstanceId:selected.databaseInstanceId});
    if (receipt.dev !== file.dev || receipt.ino !== file.ino) reject('当前物理账库与季度建账回执不一致。');
    const actual = resolveDirectFinanceTarget(selected, databasePath, {busyTimeoutMs:1000});
    assertSameScope(selected, actual.scope);
    currentMonth ??= selected.period;
    return selected;
  }

  async function clientFor(month) {
    const key = month ?? 'unbound';
    const existing = clients.get(key);
    if (existing && !existing.exited) return existing;
    clients.delete(key);
    const childWorkspace = join(runtime, key);
    mkdirSync(childWorkspace, {recursive:true});
    plainRestorePath(childWorkspace, {directory:true});
    const host = quarterHostConfig(config, childWorkspace, apiBase);
    if (month) {
      const bound = await prepareBoundBusinessSession(childWorkspace, {accountSetId:selected.accountSetId, period:month}, {quarterRepoRoot:config.productRoot});
      assertSameScope({...selected, period:month}, bound.session.scope);
    }
    // 每个子现场登记同一工作台实际打开的文件，包括从未绑定的首次建账进程。
    const file = verifyWorkspaceDatabasePath(workspace, databasePath);
    const child = verifyWorkspaceDatabasePath(childWorkspace, databasePath, {expectedInstanceId:file.instanceId});
    if (child.dev !== file.dev || child.ino !== file.ino || !await checkWorkbenchBinding(apiBase, databasePath)) {
      reject('季度终端与工作台的实际账库不一致。');
    }
    const client = new McpStdioClient(server, {cwd:childWorkspace, env:{...env, ...host.mcpEnv},
      inheritEnv:false, timeoutMs:120000}).start();
    try {
      const handshake = await client.initialize('quarter-business-host');
      if (!handshake.result?.capabilities?.tools) reject('季度财税工具连接失败。');
      clients.set(key, client);
      return client;
    } catch (error) { await client.close(); throw error; }
  }

  async function resumeAccount() {
    if (pending) {
      publish(accountDir, 'receipt.json', pending);
      await readSelection();
      if (selectedCall !== pending.callId) reject('当前工作区已选定另一笔建账回执，请核对原调用。');
      pending = null;
    } else await readSelection();
    if (selected && clients.has('unbound')) {
      const initial = clients.get('unbound');
      clients.delete('unbound');
      await initial.close();
    }
    return selected;
  }

  async function call(tool, args) {
    await resumeAccount();
    // 仅业务合同中的账期决定所用进程。脚本参数、原件中的历史期和资产起提月均不切换。
    let requested = args.target?.period ?? args.scope?.period ?? args.period;
    if (requested === undefined && selected && Number(args.accountSetId) === selected.accountSetId &&
        ['voucher_post','voucher_unpost','voucher_delete'].includes(tool) && ['number','string'].includes(typeof args.voucherId)) {
      const db = openWithoutCreating(databasePath, true, 1000);
      try {
        requested = db.prepare('SELECT period FROM vouchers WHERE id=? AND account_set_id=?').get(args.voucherId,selected.accountSetId)?.period;
      } finally { db.close(); }
      if (requested !== undefined && !quarterPeriod(requested)) reject('该凭证的所属月份超出本次第一季度授权。');
    }
    const month = selected && (quarterPeriod(requested) ? requested : currentMonth);
    const client = await clientFor(month);
    const creating = !selected && mayCreate(tool, args);
    const enterpriseKey = creating && creationEnterprise(tool, args);
    const release = creating && claimCreation(config, client.child.pid, enterpriseKey);
    let settled = true;
    try {
      // 另一终端可能刚发布企业身份。该请求必须改由已绑定进程执行。
      if (creating && await readSelection()) return await call(tool, args);
      const file = creating && verifyWorkspaceDatabasePath(workspace, databasePath);
      const previouslyPresent = creating && hasEnterprise(databasePath,enterpriseKey);
      settled = false;
      const response = await client.rpc('tools/call', {name:tool, arguments:args});
      // 运输失败或库中新出现了企业但缺少成功回执时，不让另一个终端改选企业。
      settled = !creating || previouslyPresent || !hasEnterprise(databasePath,enterpriseKey);
      if (response.error) return {isError:true, error:response.error};
      const result = response.result;
      const data = creating && !result?.isError && accountReceipt(result.structuredContent, tool);
      if (data) {
        pending = {version:1, callId:result._meta?.financeCall?.callId, accountSetId:data.accountSetId,
          enterpriseKey, databaseInstanceId:file.instanceId, dev:file.dev, ino:file.ino};
        try { await resumeAccount(); await clientFor(currentMonth); }
        catch (error) {
          // 写入已经成功；回传原回执，并仅在下一次业务调用前续核绑定。
          return {...result, _meta:{...result._meta, quarterBinding:{status:'binding_required', message:error.message, retryWrite:false}}};
        }
        settled = true;
      } else if (selected && quarterPeriod(requested) && !result?.isError) currentMonth = requested;
      return result;
    } finally { if (release && settled) release(); }
  }

  const close = () => Promise.all([...clients.values()].map(client => client.close()));
  try {
    await resumeAccount();
    await clientFor(currentMonth);
    return {call, async list() { await resumeAccount(); return (await (await clientFor(currentMonth)).rpc('tools/list')).result?.tools ?? []; }, close};
  } catch (error) { await close(); throw error; }
}
