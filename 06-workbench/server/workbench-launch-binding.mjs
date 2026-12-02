import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { assertRestoreOpenPath, plainRestorePath } from './local-restore-control.mjs';
import { openExistingWorkspaceDatabase, openWithoutCreating, withWorkbenchDatabase } from './workbench-database-handle.mjs';
import { isQuarterHost, QUARTER_ENDPOINT } from './quarter-workspace-config.mjs';

function reject(code, message = code) {
  throw Object.assign(new Error(message), { code });
}

// 已有部分使用文件系统的规范名称，尚未建库的尾部按原名逐段比较。
function canonicalPath(value, directory = false) {
  if (typeof value !== 'string' || !isAbsolute(value) || /[\0\r\n]/.test(value) || value.split(/[\\/]/).includes('..')) {
    reject('workbench_launch_path_invalid');
  }
  const tail = [];
  let path = resolve(value);
  while (!lstatSync(path, { throwIfNoEntry: false })) {
    if (dirname(path) === path) reject('workbench_launch_path_invalid');
    tail.unshift(basename(path));
    path = dirname(path);
  }
  plainRestorePath(path, { directory: directory || tail.length > 0 });
  return join(realpathSync.native(path), ...tail);
}

export function prepareWorkbenchLaunch(env = process.env, cwd = process.cwd()) {
  const explicit = env.FINANCE_WORKSPACE !== undefined;
  const workspace = explicit ? env.FINANCE_WORKSPACE : cwd;
  if (!explicit && !lstatSync(join(cwd, '.finance/host.json'), { throwIfNoEntry: false })) return null;
  const root = canonicalPath(workspace, true);
  // 平铺工作台也能消费同一份配置。这里只读现场标识和开库参数，不加载宿主可执行代码。
  const configPath = join(root, '.finance/host.json');
  plainRestorePath(configPath);
  if (lstatSync(configPath).size > 1024 * 1024) reject('workbench_launch_config_invalid');
  let config;
  try { config = JSON.parse(readFileSync(configPath, 'utf8')); }
  catch { reject('workbench_launch_config_invalid'); }
  if (!explicit && config?.mcpEnv?.FINANCE_MODEL_BACKEND !== 'builtin') return null;
  const quarter = config?.quarterWorkspace === config?.workspace && isQuarterHost(config, root);
  if (config?.version !== 'finance-business-host/1' || config.mcpEnv?.FINANCE_MCP_PROFILE !== 'direct' ||
      (!['pi','claude-code','dsh','zcode'].includes(config.host) && !quarter)) reject('workbench_launch_config_invalid');
  const databasePath = canonicalPath(config.databasePath);
  if (canonicalPath(config.workspace, true) !== root ||
      canonicalPath(config.mcpEnv.FINANCE_DATABASE_PATH) !== databasePath ||
      canonicalPath(join(dirname(databasePath), 'workbench.db')) !== databasePath ||
      (env.FINANCE_DATABASE_PATH !== undefined && canonicalPath(env.FINANCE_DATABASE_PATH) !== databasePath) ||
      (env.WORKBENCH_DATA_DIR !== undefined && canonicalPath(env.WORKBENCH_DATA_DIR, true) !== dirname(databasePath))) {
    reject('workbench_launch_database_mismatch');
  }

  const endpoint = new URL(config.mcpEnv.FINANCE_API_BASE);
  if (endpoint.protocol !== 'http:' || !endpoint.port || (endpoint.port === '0' && !(quarter && endpoint.origin === QUARTER_ENDPOINT)) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) || endpoint.origin !== config.mcpEnv.FINANCE_API_BASE ||
      (env.FINANCE_API_BASE !== undefined && env.FINANCE_API_BASE !== endpoint.origin) ||
      (env.PORT !== undefined && env.PORT !== endpoint.port)) {
    reject('workbench_launch_endpoint_mismatch');
  }
  const host = endpoint.hostname === '[::1]' ? '::1' : endpoint.hostname;
  if (env.HOST !== undefined && env.HOST !== host) reject('workbench_launch_endpoint_mismatch');
  env.WORKBENCH_DATA_DIR = dirname(databasePath);
  env.FINANCE_DATABASE_PATH = databasePath;
  env.PORT = endpoint.port;
  env.HOST = host;
  return { workspace: root, databasePath, apiBase: endpoint.origin };
}

// 调用方已取得监听端口。工作区采用已有库或显式创建的新库，迁移沿用核实过的那条连接。
export async function loadWorkbenchDatabase(launch, args, loadServices) {
  const create = args.includes('--create-database');
  if (!launch) {
    if (create) reject('workbench_launch_workspace_required', '请先选择已有工作区，再用 --create-database 在其指定位置建库。');
    return loadServices();
  }
  if (create && args.length !== 1) reject('workbench_launch_create_arguments_invalid');
  const {workspace, databasePath} = launch;
  const {readWorkspaceDatabaseBinding, verifyWorkspaceDatabase} = await import('./workspace-database-identity.mjs');
  const {claimFreshDataDir, FRESH_CLAIM_MARKER, releaseFreshClaim} = await import('./local-batch-storage.mjs');
  const targetDir = dirname(databasePath);
  const readonly = process.env.WORKBENCH_DATABASE_MODE === 'readonly';
  if (lstatSync(join(targetDir, FRESH_CLAIM_MARKER), {throwIfNoEntry:false})) {
    reject('workbench_database_creation_incomplete', '账库创建仍在进行或上次创建已中断，请保留现场并核实创建结果后再启动。');
  }
  if (create && (readonly || readWorkspaceDatabaseBinding(workspace, databasePath) || lstatSync(databasePath, {throwIfNoEntry:false}))) {
    reject('workbench_database_creation_conflict', '当前工作区不能新建账库。已有库请普通启动，原库缺失请恢复原账库；新建操作不会覆盖已有文件。');
  }
  if (create) assertRestoreOpenPath(databasePath);
  const claim = create ? claimFreshDataDir(targetDir, {allowUnrelatedFiles:true}) : null;
  let db;
  try {
    db = claim ? openWithoutCreating(databasePath, false)
      : await openExistingWorkspaceDatabase(workspace, databasePath, readonly, {allowAdoption:true});
    const services = await withWorkbenchDatabase(databasePath, db, loadServices);
    if (services.db !== db) reject('workbench_launch_database_mismatch');
    verifyWorkspaceDatabase(workspace, databasePath, db, {creating:Boolean(claim)});
    if (claim) releaseFreshClaim(claim);
    return services;
  } catch (error) {
    try { db?.close(); } catch { /* 下层可能已关闭拒绝的连接。 */ }
    // 显式建库中断或失败时保留创建标记与全部文件，防止下次普通启动接着迁移半库。
    throw error;
  }
}
