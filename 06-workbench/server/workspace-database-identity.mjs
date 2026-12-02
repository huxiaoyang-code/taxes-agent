// 同一工作区的 Web 和宿主共用这份只写一次的账库身份。账套和本期仍由业务会话管理。
import { lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { assertRestoreOpenPath, assertRestoreWritable, isRestoreUuid, plainRestorePath } from './local-restore-control.mjs';

function mismatch() {
  return Object.assign(new Error('当前账库与工作区绑定不一致。请恢复原账库，或为已核实的新账库创建工作区。'), {code:'finance_workbench_database_mismatch'});
}

function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !isAbsolute(left) || !isAbsolute(right)) return false;
  if (resolve(left) === resolve(right)) return true;
  try { return realpathSync.native(left) === realpathSync.native(right); } catch { return false; }
}

function readMetadata(path) {
  const file = lstatSync(path, {throwIfNoEntry:false});
  if (!file) return null;
  if (!file.isFile() || file.nlink !== 1 || file.size > 1024 * 1024) throw mismatch();
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw mismatch();
    return record;
  } catch { throw mismatch(); }
}

function workspaceBindings(workspace, databasePath) {
  const dir = join(workspace, '.finance');
  plainRestorePath(dir, {directory:true});
  const config = readMetadata(join(dir, 'host.json'));
  if (config?.version !== 'finance-business-host/1' || !samePath(config.workspace, workspace) ||
      !samePath(config.databasePath, databasePath) || !samePath(config.mcpEnv?.FINANCE_DATABASE_PATH, databasePath)) throw mismatch();
  const destination = join(dir, 'database-binding');
  let pin = null;
  if (lstatSync(destination, {throwIfNoEntry:false})) {
    plainRestorePath(destination, {directory:true});
    pin = readMetadata(join(destination, 'identity.json'));
    if (pin?.version !== 1 || !samePath(pin.databasePath, databasePath) || !isRestoreUuid(pin.instanceId) ||
        typeof pin.dev !== 'string' || typeof pin.ino !== 'string') throw mismatch();
  }
  const session = readMetadata(join(dir, 'business-session.json'));
  if (session && (session.version !== 'finance-business-session/1' || !samePath(session.workspace, workspace) ||
      !samePath(session.databasePath, databasePath) || !isRestoreUuid(session.scope?.databaseInstanceId) ||
      !Number.isSafeInteger(session.scope?.accountSetId) || session.scope.accountSetId <= 0 ||
      typeof session.scope.enterpriseKey !== 'string' || !session.scope.enterpriseKey ||
      (pin && session.scope.databaseInstanceId !== pin.instanceId))) throw mismatch();
  return {dir, destination, pin, scope:session?.scope};
}

export function readWorkspaceDatabaseBinding(workspace, databasePath) {
  const {pin, scope} = workspaceBindings(workspace, databasePath);
  return pin ?? (scope ? {instanceId:scope.databaseInstanceId} : null);
}

function assertPin(pin, current) {
  if (pin.instanceId !== current.instanceId || pin.dev !== current.dev || pin.ino !== current.ino) throw mismatch();
}

function publishIdentity(workspace, databasePath, bindings, current) {
  // 在同一目录准备完整文件，再一次性发布非空目录。并发启动只能接受先发布的身份。
  const pending = mkdtempSync(join(bindings.dir, '.database-binding-'));
  const staging = join(pending, 'identity.json');
  try {
    writeFileSync(staging, JSON.stringify(current) + '\n', {flag:'wx', mode:0o600, flush:true});
    try { renameSync(pending, bindings.destination); }
    catch (error) {
      if (!lstatSync(bindings.destination, {throwIfNoEntry:false})) throw error;
      const {pin} = workspaceBindings(workspace, databasePath);
      if (!pin) throw mismatch();
      assertPin(pin, current);
    }
  } finally {
    if (lstatSync(staging, {throwIfNoEntry:false})) unlinkSync(staging);
    if (lstatSync(pending, {throwIfNoEntry:false})) rmdirSync(pending);
  }
}

export function verifyWorkspaceDatabase(workspace, databasePath, db, {remember = true, expectedInstanceId, expectedScope, creating = false} = {}) {
  // 首次建库的拥有者在正式登记后才释放创建标记。其他进程不能提前接管半成品。
  if (!creating && lstatSync(join(dirname(databasePath), '.local-batch-create'), {throwIfNoEntry:false})) {
    throw Object.assign(new Error('账库尚未完成首次创建，请核对创建结果后再打开。'), {code:'workbench_database_creation_incomplete'});
  }
  const bindings = workspaceBindings(workspace, databasePath);
  // location 直接读取 SQLite 句柄元数据，在受审计的提交回调里也无需放宽 SQL 授权。
  const opened = db.location();
  if (!samePath(opened, databasePath)) throw mismatch();
  const {dev, ino} = plainRestorePath(resolve(opened));
  let instances;
  try {
    instances = db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').all();
    db.prepare('SELECT id FROM account_sets LIMIT 0').all();
  } catch (error) {
    if ([5, 6].includes(error.errcode & 255)) {
      throw Object.assign(new Error('账库暂时忙，请稍后重试。'), {code:'finance_target_unavailable'});
    }
    throw mismatch();
  }
  if (instances.length !== 1 || !isRestoreUuid(instances[0].instance_id)) throw mismatch();
  const current = {version:1, databasePath:realpathSync.native(databasePath), instanceId:instances[0].instance_id, dev, ino};
  if (expectedInstanceId !== undefined && expectedInstanceId !== current.instanceId) throw mismatch();
  if (bindings.pin) assertPin(bindings.pin, current);
  if (expectedScope && (!bindings.scope ||
      ['databaseInstanceId','enterpriseKey','accountSetId','period'].some(key => bindings.scope[key] !== expectedScope[key]))) throw mismatch();
  if (bindings.scope) {
    const {databaseInstanceId, accountSetId, enterpriseKey} = bindings.scope;
    if (databaseInstanceId !== current.instanceId) throw mismatch();
    const enterprise = db.prepare('SELECT enterprise_key FROM import_enterprise_account_sets WHERE account_set_id=?').get(accountSetId);
    if (enterprise?.enterprise_key !== enterpriseKey) throw mismatch();
  }
  if (!bindings.pin && remember) publishIdentity(workspace, databasePath, bindings, current);
  return current;
}

export function verifyWorkspaceDatabasePath(workspace, databasePath, options) {
  assertRestoreOpenPath(databasePath, {busyTimeoutMs:1000});
  const db = new DatabaseSync(databasePath, {readOnly:true, timeout:1000});
  try {
    db.exec('BEGIN');
    assertRestoreWritable(db);
    return verifyWorkspaceDatabase(workspace, databasePath, db, options);
  } finally { db.close(); }
}

export function openWithoutCreating(databasePath, readOnly, openingTimeoutMs = 0) {
  const url = pathToFileURL(databasePath);
  url.searchParams.set('mode', readOnly ? 'ro' : 'rw');
  return new DatabaseSync(url.href, {readOnly, timeout:openingTimeoutMs});
}

// 企业记忆等业务写入必须打开刚才核实的现库，即使文件在两次打开之间被移走也不能建库。
export function openExistingBusinessDatabase(binding, {readOnly = false} = {}) {
  const db = openWithoutCreating(binding.dbPath, readOnly);
  try {
    if (process.env.FINANCE_MODEL_BACKEND === 'builtin' && process.env.FINANCE_WORKSPACE) {
      verifyWorkspaceDatabase(process.env.FINANCE_WORKSPACE, binding.dbPath, db, {expectedInstanceId:binding.scope.databaseInstanceId});
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
