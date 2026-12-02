// 季度终端的临时子进程共用操作者准备的原件、账库和调用记录。
import {lstatSync, readFileSync, realpathSync} from 'node:fs';
import {isAbsolute, join, relative, sep} from 'node:path';

export const QUARTER_ENDPOINT = 'http://127.0.0.1:0';
export const quarterPeriod = value => typeof value === 'string' && /^2026-0[1-3]$/.test(value);

export function isQuarterHost(config, workspace) {
  if (config?.host !== 'quarter' || !isAbsolute(config.quarterWorkspace ?? '') || !isAbsolute(config.workspace ?? '')) return false;
  if (config.workspace !== workspace) {
    try { if (realpathSync.native(config.workspace) !== realpathSync.native(workspace)) return false; }
    catch { return false; }
  }
  const root = config.quarterWorkspace;
  const env = config.mcpEnv;
  if (env?.FINANCE_MODEL_BACKEND !== 'builtin' || config.databasePath !== join(root, '账库', 'workbench.db') ||
      config.auditDir !== join(root, '调用记录') || env.FINANCE_SOURCE_ROOT !== join(root, '业务资料') ||
      env.FINANCE_WORKSPACE !== config.workspace || env.FINANCE_BUSINESS_SESSION !== join(config.workspace, '.finance', 'business-session.json')) return false;
  const marker = join(root, '.quarter-host.json');
  try {
    const file = lstatSync(marker);
    if (!file.isFile() || file.nlink !== 1 || file.size > 1024 * 1024) return false;
    const quarter = JSON.parse(readFileSync(marker, 'utf8'));
    if (quarter.version !== 'finance-quarter-workspace/1' || quarter.workspace !== root ||
        quarter.productRoot !== config.repoRoot || quarter.databasePath !== config.databasePath ||
        quarter.auditDir !== config.auditDir || quarter.sourceRoot !== env.FINANCE_SOURCE_ROOT ||
        quarter.periodFrom !== '2026-01' || quarter.periodThrough !== '2026-03') return false;
  } catch { return false; }
  if (config.workspace === root) return env.FINANCE_API_BASE === QUARTER_ENDPOINT;
  const parts = relative(join(root, '.finance', 'quarter-connections'), config.workspace).split(sep);
  return parts.length === 2 && /^[a-f0-9-]{36}$/.test(parts[0]) &&
    (parts[1] === 'unbound' || quarterPeriod(parts[1])) && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(env.FINANCE_API_BASE);
}
