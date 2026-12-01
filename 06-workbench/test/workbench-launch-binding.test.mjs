import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, writeBundle } from '../../05-reconstruction/codex/hosts/shared/config.mjs';
import { buildConfig } from '../../05-reconstruction/codex/hosts/dsh/adapter.mjs';
import { prepareWorkbenchLaunch } from '../server/workbench-launch-binding.mjs';

const serverPath = fileURLToPath(new URL('../server/server.mjs', import.meta.url));
function fixture(t, port = 8787, hostname = '127.0.0.1') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'workbench-launch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = join(root, '账库', 'workbench.db');
  const apiBase = 'http://' + hostname + ':' + port;
  function generate(name, modelBackend, db = databasePath) {
    const context = createContext({ nodePath: process.execPath, apiBase, modelBackend, databasePath: db, outputDir: join(root, name) });
    writeBundle(context, buildConfig(context));
    return context.outputDir;
  }
  return { root, databasePath, apiBase, generate };
}

test('新现场以宿主保存的路径和端口启动，老现场未选内置时沿用独立配置', t => {
  const { root, databasePath, apiBase, generate } = fixture(t);
  const workspace = generate('新现场', 'builtin');
  const env = {};
  assert.deepEqual(prepareWorkbenchLaunch(env, workspace), { workspace, databasePath, apiBase });
  assert.equal(env.WORKBENCH_DATA_DIR, dirname(databasePath));
  assert.equal(env.FINANCE_DATABASE_PATH, databasePath);
  assert.equal(env.PORT, '8787');
  assert.equal(existsSync(databasePath), false);
  assert.deepEqual(prepareWorkbenchLaunch({ FINANCE_WORKSPACE: workspace }, root), { workspace, databasePath, apiBase });
  const previous = { WORKBENCH_DATA_DIR: root, PORT: '0' };
  assert.equal(prepareWorkbenchLaunch(previous, generate('旧现场')), null);
  assert.deepEqual(previous, { WORKBENCH_DATA_DIR: root, PORT: '0' });
});

test('显式库冲突、目录链接和已有文件的硬链接在开库前拒绝', t => {
  const { root, databasePath, generate } = fixture(t);
  const workspace = generate('工作区', 'builtin');
  const other = join(root, '另一处');
  for (const env of [{ WORKBENCH_DATA_DIR: other }, { FINANCE_DATABASE_PATH: join(other, 'workbench.db') }]) {
    assert.throws(() => prepareWorkbenchLaunch(env, workspace), { code: 'workbench_launch_database_mismatch' });
  }
  for (const env of [{ PORT: '8788' }, { PORT: '0' }, { FINANCE_API_BASE: 'http://127.0.0.1:8788' }]) {
    assert.throws(() => prepareWorkbenchLaunch(env, workspace), { code: 'workbench_launch_endpoint_mismatch' });
  }
  mkdirSync(other);
  const linked = join(root, '目录链接');
  symlinkSync(other, linked, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepareWorkbenchLaunch({}, generate('目录别名', 'builtin', join(linked, 'workbench.db'))),
    { code: 'restore_target_binding_mismatch' });
  assert.equal(existsSync(databasePath), false);
  mkdirSync(dirname(databasePath));
  writeFileSync(databasePath, '合成文件');
  linkSync(databasePath, join(other, 'workbench.db'));
  assert.throws(() => prepareWorkbenchLaunch({}, workspace), { code: 'restore_target_binding_mismatch' });
});

test('现场端口已占用时不建目录、不创建账库，也不迁移已有账库', async t => {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  try {
    const { root, databasePath, generate } = fixture(t, listener.address().port);
    const workspace = generate('端口已占用', 'builtin');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FINANCE_|WORKBENCH_|HOST$|PORT$|NODE_OPTIONS$)/i.test(key)));
    Object.assign(env, {TEMP:root, TMP:root, TMPDIR:root});
    function expectPortConflict(...args) {
      const result = spawnSync(process.execPath, [serverPath, ...args], {cwd:workspace, env, windowsHide:true, encoding:'utf8', timeout:20000});
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /EADDRINUSE/);
      assert.doesNotMatch(result.stdout, /http:\/\//);
    }
    expectPortConflict('--create-database');
    const dataDir = dirname(databasePath);
    assert.equal(existsSync(dataDir), false);
    mkdirSync(dataDir);
    const existing = new DatabaseSync(databasePath);
    try { existing.exec('CREATE TABLE synthetic_marker(value TEXT); INSERT INTO synthetic_marker VALUES (\'untouched\')'); }
    finally { existing.close(); }
    const before = readFileSync(databasePath);
    expectPortConflict();
    assert.deepEqual(readdirSync(dataDir), ['workbench.db']);
    assert.deepEqual(readFileSync(databasePath), before);
  } finally {
    await new Promise(resolve => listener.close(resolve));
  }
});

test('真实工作台在冲突时不建库，单独启动可在现场端口打开指定账库', async t => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const { root, databasePath, apiBase, generate } = fixture(t, port);
  const workspace = generate('工作区', 'builtin');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FINANCE_|WORKBENCH_|HOST$|PORT$|NODE_OPTIONS$)/i.test(key)));
  Object.assign(env, { TEMP: root, TMP: root, TMPDIR: root, WORKBENCH_DATA_DIR: dirname(databasePath) });
  const wrong = join(root, '冲突位置');
  const failed = spawnSync(process.execPath, [serverPath], {
    cwd: root, env: { ...env, FINANCE_WORKSPACE: workspace, WORKBENCH_DATA_DIR: wrong }, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /workbench_launch_database_mismatch/);
  assert.equal(failed.stdout.includes('http://'), false);
  assert.equal(existsSync(wrong), false);
  assert.equal(existsSync(databasePath), false);

  await withPrintedAddress(workspace, env, async base => {
    assert.equal(base, apiBase);
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM account_sets').get().n, 0); }
    finally { db.close(); }
  }, ['--create-database']);
});

// 按输出的两个入口核对同一地址，并实际打开页面及 API。
async function withPrintedAddress(cwd, env, verify, args = []) {
  const stopSignal = 'data:text/javascript,' + encodeURIComponent("process.once('message', () => process.emit('SIGTERM'))");
  const child = spawn(process.execPath, ['--import', stopSignal, serverPath, ...args], {
    cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const closed = once(child, 'close');
  let stdout = '', stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('工作台启动超时')), 20000);
      closed.then(() => { clearTimeout(timer); reject(Error(stderr)); }, reject);
      child.stdout.on('data', bytes => {
        stdout += bytes;
        if (stdout.includes('/agent/tools/<name>')) { clearTimeout(timer); resolve(); }
      });
    });
    const base = stdout.match(/^记账\+报表工作台:\s+(http:\/\/\S+)\/$/m)?.[1];
    assert.ok(base, stdout);
    assert.equal(stdout.match(/^Agent 工具入口:\s+(\S+)/m)?.[1], base + '/agent/tools/<name>');
    assert.equal((await fetch(base + '/')).status, 200);
    const meta = await fetch(base + '/api/meta');
    assert.equal(meta.status, 200);
    assert.ok((await meta.json()).coa);
    const response = await fetch(base + '/agent/tools/account_context', {
      method:'POST', headers:{'content-type':'application/json'}, body:'{}',
    });
    assert.equal(response.status, 200);
    assert.ok(Array.isArray((await response.json()).account_sets));
    await verify(base);
  } finally {
    if (child.connected) child.send('stop');
    const killTimer = setTimeout(() => child.kill(), 10000);
    try { await closed; } finally { clearTimeout(killTimer); }
  }
}

test('IPv6 工作区和手工启动都打印可打开的地址，随机端口取实际分配值', async t => {
  const probe = createServer();
  probe.listen(0, '::1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const { root, apiBase, generate } = fixture(t, port, '[::1]');
  const workspace = generate('IPv6 工作区', 'builtin');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(FINANCE_|WORKBENCH_|HOST$|PORT$|NODE_OPTIONS$)/i.test(key)));
  Object.assign(env, { TEMP: root, TMP: root, TMPDIR: root });
  await withPrintedAddress(workspace, env, base => assert.equal(base, apiBase), ['--create-database']);
  await withPrintedAddress(root, { ...env, HOST:'::1', PORT:'0', WORKBENCH_DATA_DIR:join(root, '手工启动') }, base => {
    const url = new URL(base);
    assert.equal(url.hostname, '[::1]');
    assert.ok(Number(url.port) > 0);
  });
});
