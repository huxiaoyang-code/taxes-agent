// 工作台与已绑定的业务 worker 都在实际业务连接上核对同一账库。
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { assertRestoreOpenPath, plainRestorePath, restorePathKey } from './local-restore-control.mjs';
import { openWithoutCreating, readWorkspaceDatabaseBinding, verifyWorkspaceDatabase } from './workspace-database-identity.mjs';
export { openWithoutCreating };
const startup = new AsyncLocalStorage();
let builtinWorkspace;

// 仅由 stdio 在核对启动配置后设置。其他直接业务先加载会计模块时也要使用该现库。
export function selectBuiltinWriteWorkspace(workspace, databasePath, host) {
  if (builtinWorkspace && (workspace !== builtinWorkspace.workspace || databasePath !== builtinWorkspace.databasePath || host !== builtinWorkspace.host)) mismatch();
  builtinWorkspace = Object.freeze({workspace, databasePath, host});
}

export function currentBuiltinWriteWorkspace() {
  return startup.getStore() ? null : builtinWorkspace;
}

export function withWorkbenchDatabase(databasePath, db, load, {readSnapshot = false, existingWrite = false} = {}) {
  return startup.run({databasePath, db, readSnapshot, existingWrite}, load);
}

export function workbenchReadSnapshotPath() {
  const target = startup.getStore();
  return target?.readSnapshot ? target.databasePath : null;
}

export function workbenchExistingWritePath() {
  const target = startup.getStore();
  return target?.existingWrite ? target.databasePath : null;
}

export function currentWorkbenchDatabase(databasePath) {
  const target = startup.getStore();
  if (!target) return null;
  if (target.databasePath !== databasePath) throw new Error('workbench_launch_database_mismatch');
  return target.db;
}

export function workspaceForDatabaseWorker(databasePath, env = process.env) {
  if (!env.FINANCE_WORKSPACE || env.FINANCE_MODEL_BACKEND !== 'builtin' || !env.FINANCE_DATABASE_PATH ||
      !env.WORKBENCH_DATA_DIR || restorePathKey(env.FINANCE_DATABASE_PATH) !== restorePathKey(databasePath)) return null;
  return env.FINANCE_WORKSPACE;
}

function mismatch() {
  throw Object.assign(new Error('指定文件与工作区账库不一致，请核对并恢复原账库。'), {code:'finance_workbench_database_mismatch'});
}

export async function openExistingWorkspaceDatabase(workspace, databasePath, readOnly, {allowAdoption = false, openingTimeoutMs = 0} = {}) {
  const binding = readWorkspaceDatabaseBinding(workspace, databasePath);
  if (!lstatSync(databasePath, {throwIfNoEntry:false})) {
    const message = binding ? '工作区已绑定的账库文件缺失。请将原账库恢复到原位置后重新启动。'
      : '工作区指定的账库文件不存在。请选用已有账库；确需在此新建账库时，请加 --create-database 启动。';
    throw Object.assign(new Error(message), {code:'workbench_database_missing'});
  }
  if (!binding && !allowAdoption) mismatch();
  const file = plainRestorePath(databasePath);
  if (binding?.ino && (file.dev !== binding.dev || file.ino !== binding.ino)) mismatch();
  assertRestoreOpenPath(databasePath, {busyTimeoutMs:openingTimeoutMs});
  // 关闭陌生库最后一条可写连接可能合并其 WAL。用只读连接拒绝，再持有它核对实际业务连接。
  const probe = new DatabaseSync(databasePath, {readOnly:true, timeout:openingTimeoutMs});
  let db;
  try {
    const validate = binding ? null : (await import('./local-backup.mjs')).assertSupportedDatabaseConnection;
    if (validate) validate(probe);
    const audited = binding || probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='audit_database_instances'").get();
    const inspected = audited && verifyWorkspaceDatabase(workspace, databasePath, probe, {remember:false});
    db = openWithoutCreating(databasePath, readOnly, openingTimeoutMs);
    const currentFile = plainRestorePath(databasePath);
    if (currentFile.dev !== file.dev || currentFile.ino !== file.ino) mismatch();
    if (inspected) {
      const current = verifyWorkspaceDatabase(workspace, databasePath, db, {remember:false, expectedInstanceId:inspected.instanceId});
      if (current.dev !== inspected.dev || current.ino !== inspected.ino) mismatch();
    } else {
      // 尚无审计组件的受支持老账库只能由 Web 普通启动迁移、登记。
      validate(db);
    }
    // 只有开库核对需要等待另一宿主恢复 WAL，领域事务继续沿用原来的锁与等待策略。
    if (openingTimeoutMs) db.exec('PRAGMA busy_timeout=0');
    return db;
  } catch (error) {
    db?.close();
    throw error;
  } finally { probe.close(); }
}
