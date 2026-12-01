import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { plainRestorePath } from './local-restore-control.mjs';

function reject(code) {
  throw Object.assign(new Error(code), { code });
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
  if (config?.version !== 'finance-business-host/1' || config.mcpEnv?.FINANCE_MCP_PROFILE !== 'direct' ||
      !['pi','claude-code','dsh','zcode'].includes(config.host)) reject('workbench_launch_config_invalid');
  const databasePath = canonicalPath(config.databasePath);
  if (canonicalPath(config.workspace, true) !== root ||
      canonicalPath(config.mcpEnv.FINANCE_DATABASE_PATH) !== databasePath ||
      canonicalPath(join(dirname(databasePath), 'workbench.db')) !== databasePath ||
      (env.FINANCE_DATABASE_PATH !== undefined && canonicalPath(env.FINANCE_DATABASE_PATH) !== databasePath) ||
      (env.WORKBENCH_DATA_DIR !== undefined && canonicalPath(env.WORKBENCH_DATA_DIR, true) !== dirname(databasePath))) {
    reject('workbench_launch_database_mismatch');
  }

  const endpoint = new URL(config.mcpEnv.FINANCE_API_BASE);
  if (endpoint.protocol !== 'http:' || !endpoint.port || endpoint.port === '0' ||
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

// 此模块须先于服务端导入链中的 db.mjs 同步执行，冲突时不得创建任何账库。
export const workbenchLaunch = prepareWorkbenchLaunch();
