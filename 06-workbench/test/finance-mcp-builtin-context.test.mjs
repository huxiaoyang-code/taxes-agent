import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {registerWorkbenchEndpoint} from '../server/workbench-endpoint-binding.mjs';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {WORKBENCH, post} from './local-audit-http.test.mjs';

const contextTools = ['account_context', 'finance_context_resolve'];
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

async function startWeb(cwd, env) {
  // Windows 的 kill 会强制终止。由 IPC 触发服务自带的退出处理，释放本次端口回执。
  const stopHook = 'process.on("message", m => { if (m === "close") process.emit("SIGTERM"); })';
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(stopHook),
    join(WORKBENCH, 'server/server.mjs')], {
    cwd, env, windowsHide:true, stdio:['ignore','pipe','pipe','ipc'],
  });
  let stdout = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const done = once(child, 'close');
  async function close() {
    if (child.connected) child.send('close');
    const timer = setTimeout(() => child.kill(), 5000);
    try { await done; } finally { clearTimeout(timer); }
  }
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('工作台启动超时 ' + stderr)), 20000);
      child.stdout.on('data', chunk => {
        stdout += chunk;
        const address = stdout.match(/http:\/\/127\.0\.0\.1:\d+\//);
        if (address) { clearTimeout(timer); resolve(new URL(address[0]).origin); }
      });
      done.then(() => { clearTimeout(timer); reject(Error(stderr || stdout)); }, reject);
    });
    return {base, close};
  } catch (error) {
    await close();
    throw error;
  }
}

test('同库工作台与生成的宿主读写实际指定账套', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'finance-context-'));
  const temp = {TEMP:dir, TMP:dir, TMPDIR:dir};
  const dataDir = join(dir, 'data');
  const database = join(dataDir, 'workbench.db');
  const traceFile = join(dir, 'requests.ndjson');
  const observer = join(dir, 'observe-http.cjs');
  // 只在宿主进程观察请求路径，工作台与测试客户端的流量单独运行。
  writeFileSync(traceFile, '');
  writeFileSync(observer, `
    const {channel} = require('node:diagnostics_channel');
    const {appendFileSync} = require('node:fs');
    for (const event of ['undici:request:create', 'http.client.request.start']) {
      channel(event).subscribe(({request}) => {
        appendFileSync(process.env.TEST_CONTEXT_TRACE, JSON.stringify(request.path) + '\\n');
      });
    }
  `);
  const clean = {};
  for (const key of Object.keys(process.env)) {
    if (/^(FINANCE_|WORKBENCH_|NODE_OPTIONS$)/i.test(key)) clean[key] = '';
  }
  function workspace(label, {dbPath = database, base = web.base, mode = 'builtin'} = {}) {
    const cwd = join(dir, label);
    const args = [join(WORKBENCH, 'scripts/finance-host-config.mjs'), '--host', 'claude-code',
      '--node', process.execPath, '--api-base', base, '--database', dbPath, '--out', cwd];
    if (mode) args.push('--model-backend', mode);
    execFileSync(process.execPath, args, {env:{...process.env, ...clean}, windowsHide:true});
    const config = readJson(join(cwd, '.mcp.json')).mcpServers.finance;
    assert.equal(config.command, process.execPath);
    assert.equal(config.env.FINANCE_DATABASE_PATH, dbPath);
    return {cwd, config};
  }
  function bind(site, accountSetId, period) {
    execFileSync(process.execPath,[join(site.cwd,'start-business-session.mjs'),'--account-set-id',String(accountSetId),
      '--period',period,'--prepare-only'],{cwd:site.cwd,env:{...process.env,...clean},windowsHide:true});
    return site;
  }
  async function withHost(workspace, overrides, run) {
    const {cwd, config} = workspace;
    const client = new McpStdioClient(config.args[0], {cwd, env:{
      ...clean, ...temp, ...config.env, ...overrides,
      TEST_CONTEXT_TRACE:traceFile, NODE_OPTIONS:'--require '+JSON.stringify(observer.replaceAll('\\','/')),
    }}).start();
    try {
      await client.initialize();
      await run(client);
    } finally {
      await client.close();
    }
  }
  async function call(client, tool, args) {
    const start = readFileSync(traceFile).length;
    const result = await client.call(tool, {...args, operationId:randomUUID()});
    const requests = readFileSync(traceFile).subarray(start).toString().split(/\r?\n/).filter(Boolean).map(JSON.parse);
    return {...result, requests};
  }
  async function selected(client, accountSetId, startPeriod, openCount, closedCount) {
    const requests = [];
    for (const tool of contextTools) {
      const reply = await call(client, tool, {accountSetId});
      assert.equal(reply.isError, false, reply.text);
      assert.equal(reply.structured.accountSetId, accountSetId);
      const view = reply.structured.projection;
      assert.equal(view.accountSetId, accountSetId);
      assert.equal(view.startPeriod, startPeriod);
      assert.equal(view.openPeriodCount, openCount);
      assert.equal(view.closedPeriodCount, closedCount);
      assert.equal(view.periodCount, openCount + closedCount);
      requests.push(...reply.requests);
    }
    return requests;
  }
  const env = {...process.env, ...temp, PORT:'0', HOST:'127.0.0.1'};
  for (const key of Object.keys(clean)) delete env[key];
  Object.assign(env, {WORKBENCH_DATA_DIR:dataDir, FINANCE_DATABASE_PATH:database});
  const web = await startWeb(dir, env);
  try {
    const ids = [];
    for (const [n, period] of ['2025-11', '2026-01', '2026-03'].entries()) {
      const enterpriseKey = 'SYNTHETIC-CONTEXT-' + n;
      const reply = await post(web, '/api/account-sets', {name:enterpriseKey, start_period:period, enterprise:{enterpriseKey}});
      assert.equal(reply.status, 201, JSON.stringify(reply.body));
      ids.push(reply.body.id);
    }
    const accountSetId = ids[1];
    const list = await (await fetch(web.base + '/api/account-sets')).json();
    assert.notEqual(list[0].id, accountSetId);
    const selectedSet = list.find(set => set.id === accountSetId);
    assert.equal(selectedSet.enterprise.enterpriseKey, 'SYNTHETIC-CONTEXT-1');
    const periodsPath = '/api/account-sets/' + accountSetId + '/periods';
    const host = workspace('operator');
    await t.test('未绑定不能读取账套，绑定后分页目录只显示所选企业', async () => {
      await withHost(host, {}, async client => {
        for (const tool of contextTools) {
          for (const args of [{offset:1,limit:1},{accountSetId:999999}]) {
            const reply=await call(client,tool,args);
            assert.equal(reply.structured.error,'finance_memory_session_required');
            assert.deepEqual(reply.requests,[]);
          }
        }
      });
      bind(host,accountSetId,'2026-01');
      await withHost(host, {}, async client => {
        for (const tool of contextTools) {
          const page = await call(client, tool, {offset:0, limit:1});
          assert.equal(page.isError, false, page.text);
          assert.equal(page.structured.scope, 'global');
          assert.deepEqual(page.structured.projection.accountSetIds, [accountSetId]);
          assert.deepEqual(page.structured.projection.startPeriods, [selectedSet.start_period]);
          assert.deepEqual(page.requests, []);
          const missing = await call(client, tool, {accountSetId:999999});
          assert.equal(missing.isError, true, missing.text);
          assert.equal(missing.structured.error, 'finance_memory_session_conflict');
          assert.deepEqual(missing.requests, []);
        }
      });
    });
    await t.test('工作台登记新期间，宿主查询同一账套并写回期间状态', async t => {
      await withHost(host, {}, async client => {
        const readRequests = await selected(client, accountSetId, '2026-01', 1, 0);
        const opened = await post(web, periodsPath, {period:'2026-02', status:'open'});
        assert.equal(opened.status, 200, JSON.stringify(opened.body));
        readRequests.push(...await selected(client, accountSetId, '2026-01', 2, 0));
        const changed = await call(client, 'period_set_status', {accountSetId, period:'2026-01', status:'closed'});
        assert.equal(changed.isError, false, changed.text);
        assert.equal(changed.structured.applied, true);
        assert.deepEqual(changed.requests, []);
        const periods = await (await fetch(web.base + periodsPath)).json();
        assert.deepEqual(periods.map(({period,status}) => ({period,status})).sort((a,b)=>a.period.localeCompare(b.period)),
          [{period:'2026-01', status:'closed'}, {period:'2026-02', status:'open'}]);
        readRequests.push(...await selected(client, accountSetId, '2026-01', 1, 1));
        t.diagnostic(JSON.stringify({accountSetId, webOpened:opened.body, hostWrite:changed.requests, webReadBack:periods, contextRequests:readRequests}));
        assert.deepEqual(readRequests, []);
      });
    });
    const bound = bind(workspace('bound'),accountSetId,'2026-02');
    const binding = readJson(bound.config.env.FINANCE_BUSINESS_SESSION);
    assert.equal(binding.databasePath, database);
    assert.equal(binding.scope.accountSetId, accountSetId);
    assert.equal(binding.scope.enterpriseKey, selectedSet.enterprise.enterpriseKey);
    await t.test('端口和账库分别来自两个在运行的工作台时，同号账套仍会拒绝', async t => {
      const otherDir = join(dir, 'other-ledger');
      const otherFile = join(otherDir, 'workbench.db');
      const other = await startWeb(dir, {...env, WORKBENCH_DATA_DIR:otherDir, FINANCE_DATABASE_PATH:otherFile});
      try {
        for (let n = 0; n < 2; n++) {
          const enterpriseKey = 'SYNTHETIC-OTHER-' + n;
          const result = await post(other, '/api/account-sets', {name:enterpriseKey, start_period:'2026-02', enterprise:{enterpriseKey}});
          assert.equal(result.status, 201);
        }
        const otherSet = await (await fetch(other.base + '/api/account-sets/' + accountSetId)).json();
        assert.equal(otherSet.id, accountSetId);
        assert.notEqual(otherSet.enterprise.enterpriseKey, selectedSet.enterprise.enterpriseKey);
        assert.notEqual(otherSet.start_period, selectedSet.start_period);
        const pairs = [
          workspace('host-a-web-b', {base:other.base}),
          workspace('host-b-web-a', {dbPath:otherFile}),
        ];
        for (const pair of pairs) {
          const before = readFileSync(traceFile, 'utf8');
          await assert.rejects(withHost(pair, {}, () => {
            assert.fail('已确认的错库不可启动');
          }), /finance_workbench_database_mismatch/);
          assert.equal(readFileSync(traceFile, 'utf8'), before);
        }
        await t.test('仅修改已绑定宿主进程的端口，不能读出另一企业或关闭同号账期', async () => {
          async function periodState(base) {
            const response = await fetch(base + periodsPath);
            assert.equal(response.status, 200);
            return (await response.json()).filter(row => row.period === binding.scope.period).map(row => row.status);
          }
          const readBoth = () => Promise.all([periodState(web.base), periodState(other.base)]);
          assert.deepEqual(await readBoth(), [['open'], ['open']]);
          const requestsBefore = readFileSync(traceFile, 'utf8');
          const replies = [];
          await withHost(bound, {FINANCE_API_BASE:other.base}, async client => {
            for (const tool of contextTools) replies.push(await call(client, tool, {accountSetId}));
            replies.push(await call(client, 'period_set_status', {accountSetId, period:binding.scope.period, status:'closed'}));
          });
          assert.deepEqual(await readBoth(), [['open'], ['open']]);
          assert.equal(readFileSync(traceFile, 'utf8'), requestsBefore);
          for (const reply of replies) {
            assert.equal(reply.isError, true, reply.text);
            assert.equal(reply.structured.error, 'finance_workbench_endpoint_mismatch');
            assert.equal(reply.structured.projection, undefined);
          }
        });
        t.diagnostic(JSON.stringify({accountSetId, enterprises:[selectedSet.enterprise.enterpriseKey, otherSet.enterprise.enterpriseKey],
          startPeriods:[selectedSet.start_period, otherSet.start_period], rejectedConfigurations:pairs.length}));
      } finally {
        await other.close();
      }
    });
    await t.test('旧工作区与自选 HTTP 后端继续由指定端点响应', async () => {
      for (const mode of [null, 'http']) {
        await withHost(bind(workspace(mode ?? 'legacy', {mode}),accountSetId,'2026-02'), {}, async client => {
          const requests = await selected(client, accountSetId, '2026-01', 1, 1);
          assert.deepEqual(requests, contextTools.map(tool => '/agent/model-tools/' + tool));
          for (const status of ['closed', 'open']) {
            const reply = await call(client, 'period_set_status', {accountSetId, period:'2026-02', status});
            assert.equal(reply.isError, false, reply.text);
            assert.equal(reply.structured.applied, true);
            assert.deepEqual(reply.requests, ['/agent/model-tools/period_set_status']);
            const response = await fetch(web.base + periodsPath);
            assert.equal(response.status, 200);
            const periods = await response.json();
            assert.equal(periods.find(row => row.period === '2026-02')?.status, status);
          }
        });
      }
    });
    await t.test('受保护的自定义端点能拒绝已配置令牌的内置工作区', async () => {
      const token = randomUUID();
      const received = [];
      let unregister, db;
      const endpoint = createServer((req, res) => {
        received.push({path:req.url, tokenPresented:req.headers.authorization === 'Bearer ' + token});
        res.writeHead(403).end();
      });
      try {
        endpoint.listen(0, '127.0.0.1');
        await once(endpoint, 'listening');
        db = new DatabaseSync(database,{readOnly:true});
        unregister = registerWorkbenchEndpoint(endpoint.address(),db);
        const protectedHost = bind(workspace('protected', {base:'http://127.0.0.1:' + endpoint.address().port}),accountSetId,'2026-02');
        await withHost(protectedHost, {FINANCE_API_TOKEN:token}, async client => {
          for (const tool of contextTools) {
            const reply = await call(client, tool, {accountSetId});
            assert.equal(reply.isError, true);
            assert.equal(reply.structured.error, 'backend_http_error');
            assert.deepEqual(reply.requests, ['/agent/model-tools/' + tool]);
          }
        });
        assert.deepEqual(received, contextTools.map(tool => ({path:'/agent/model-tools/' + tool, tokenPresented:true})));
        unregister();
        await withHost(protectedHost,{FINANCE_API_TOKEN:token},async client=>{
          const denied=await call(client,'account_context',{accountSetId});
          assert.equal(denied.structured.error,'finance_workbench_restart_required');
          assert.deepEqual(denied.requests,[]);
        });
        assert.equal(received.length,contextTools.length);
      } finally {
        unregister?.();
        db?.close();
        const closed = once(endpoint, 'close');
        endpoint.close();
        endpoint.closeAllConnections();
        await closed;
      }
    });
    await t.test('宿主显式清空后端地址时返回原有未配置错误', async () => {
      await withHost(bound, {FINANCE_API_BASE:''}, async client => {
        for (const tool of contextTools) {
          const reply = await call(client, tool, {accountSetId});
          assert.equal(reply.isError, true, reply.text);
          assert.equal(reply.structured.error, 'backend_not_configured');
          assert.deepEqual(reply.requests, []);
        }
      });
    });
    await t.test('已绑定宿主拒绝进程改指其他库', async () => {
      await assert.rejects(withHost(bound, {FINANCE_DATABASE_PATH:join(dir, 'other.db')}, () => {
        assert.fail('宿主不应在错库上启动');
      }), /host_business_binding_mismatch/);
    });
    await t.test('首次绑账缺库时按工作区端口区分旧工作台、已登记工作台和离线', async () => {
      const dbPath = join(dir, 'missing-first-bind', 'workbench.db');
      function prepare(site, expected, extra = {}) {
        const sessionFile = site.config.env.FINANCE_BUSINESS_SESSION;
        assert.equal(existsSync(sessionFile), false);
        const result = spawnSync(process.execPath, [join(site.cwd, 'start-business-session.mjs'),
          '--account-set-id', String(accountSetId), '--period', '2026-02', '--prepare-only'], {
          cwd:site.cwd, env:{...process.env,...clean,...site.config.env,...extra}, encoding:'utf8', windowsHide:true, timeout:10000,
        });
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, expected);
        assert.equal(existsSync(sessionFile), false);
        assert.equal(existsSync(dbPath), false);
      }
      const missing = /Error: finance_target_database_missing/;
      prepare(workspace('first-bind-registered', {dbPath}), missing);
      const requests = [];
      const old = createServer((req,res) => {requests.push(req.url); res.writeHead(503).end();});
      old.listen(0, '127.0.0.1');
      await once(old, 'listening');
      const base = 'http://127.0.0.1:' + old.address().port;
      let site;
      try {
        site = workspace('first-bind-builtin', {base,dbPath});
        prepare(site, /Error: finance_workbench_restart_required.*工作台和宿主.*同一工作区.*重新启动/);
        prepare(site, missing, {FINANCE_API_TOKEN:randomUUID()});
        for (const mode of [null,'http']) prepare(workspace('first-bind-' + (mode ?? 'legacy'), {base,dbPath,mode}), missing);
        const incomplete = workspace('first-bind-no-host', {base,dbPath});
        const configFile = join(incomplete.cwd, '.finance', 'host.json');
        renameSync(configFile, configFile + '.saved');
        prepare(incomplete, /Error: host_business_file_missing/);
      } finally {
        const closed = once(old, 'close');
        old.close();
        old.closeAllConnections();
        await closed;
      }
      assert.deepEqual(requests, []);
      prepare(site, missing);
    });
    await t.test('同一宿主进程在工作台释放的原端口重查新服务时拒绝错库', async () => {
      await withHost(host, {}, async client => {
        assert.deepEqual(await selected(client, accountSetId, '2026-01', 1, 1), []);
        await web.close();
        const otherDir = join(dir, 'other-ledger');
        const replacement = await startWeb(dir, {...env, PORT:new URL(web.base).port, WORKBENCH_DATA_DIR:otherDir,
          FINANCE_DATABASE_PATH:join(otherDir, 'workbench.db')});
        try {
          assert.equal(replacement.base, web.base);
          const otherSet = await (await fetch(replacement.base + '/api/account-sets/' + accountSetId)).json();
          assert.equal(otherSet.enterprise.enterpriseKey, 'SYNTHETIC-OTHER-1');
          for (const tool of contextTools) {
            const reply = await call(client, tool, {accountSetId});
            assert.equal(reply.isError, true, reply.text);
            assert.equal(reply.structured.projection, undefined);
            assert.deepEqual(reply.requests, []);
          }
        } finally {
          await replacement.close();
        }
      });
    });
    await web.close();
    await t.test('同一宿主遇到未登记的监听服务拒绝查询和关账，停服后恢复离线读取', async t => {
      await withHost(bound, {}, async client => {
        const received = [];
        const endpoint = createServer((req, res) => {
          received.push({method:req.method, path:req.url});
          res.writeHead(503).end();
        });
        endpoint.listen(Number(new URL(web.base).port), '127.0.0.1');
        await once(endpoint, 'listening');
        try {
          for (const tool of [...contextTools, 'period_set_status']) {
            const args = tool === 'period_set_status' ? {accountSetId, period:'2026-02', status:'closed'} : {accountSetId};
            const reply = await call(client, tool, args);
            assert.equal(reply.isError, true, reply.text);
            assert.equal(reply.structured.error, 'finance_workbench_restart_required');
            assert.match(reply.structured.message, /工作台和宿主.*重新启动/);
            assert.equal(reply.structured.projection, undefined);
            assert.deepEqual(reply.requests, []);
          }
          await t.test('工作区尚未建库时优先提示旧工作台和宿主从同一工作区重启', async () => {
            const missingDirectory = join(dir, 'missing-with-old-web');
            const missing = join(missingDirectory, 'workbench.db');
            const incomplete = workspace('unbuilt-with-old-web', {dbPath:missing});
            assert.equal(existsSync(missingDirectory), false);
            await withHost(incomplete, {}, async client => {
              for (const tool of contextTools) {
                const reply = await call(client, tool, {accountSetId});
                assert.equal(reply.isError, true, reply.text);
                assert.equal(reply.structured.error, 'finance_workbench_restart_required');
                assert.match(reply.structured.message, /工作台和宿主.*同一工作区.*重新启动/);
                assert.equal(reply.structured.projection, undefined);
                assert.deepEqual(reply.requests, []);
              }
            });
            assert.equal(existsSync(missingDirectory), false);
          });
          assert.deepEqual(received, []);
        } finally {
          const closed = once(endpoint, 'close');
          endpoint.close();
          endpoint.closeAllConnections();
          await closed;
        }
        assert.deepEqual(await selected(client, accountSetId, '2026-01', 1, 1), []);
      });
    });
    await t.test('已绑定库被移走时，业务启动器、新 stdio 和在运行的宿主均识别旧工作台', async () => {
      const moved = join(dir, '暂存的合成账库.db');
      const requests = [];
      const old = createServer((req,res) => {requests.push(req.url); res.writeHead(503).end();});
      function launch(entry, freeArgs = []) {
        const result = spawnSync(process.execPath, [entry, ...freeArgs], {cwd:bound.cwd,
          env:{...process.env,...clean,...bound.config.env}, windowsHide:true, input:'', encoding:'utf8', timeout:10000});
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stderr);
        return result.stderr;
      }
      const launcher = join(bound.cwd, 'start-business-session.mjs');
      await withHost(bound, {}, async live => {
        renameSync(database, moved);
        try {
          assert.match(launch(launcher, ['--check']), /finance_target_database_missing/);
          old.listen(Number(new URL(web.base).port), '127.0.0.1');
          await once(old, 'listening');
          for (const failure of [launch(launcher, ['--check']), launch(launcher, ['--','--claude-cli',process.execPath]),
            launch(bound.config.args[0])]) {
            assert.match(failure, /finance_workbench_restart_required/);
            assert.match(failure, /工作台和宿主.*同一工作区.*重新启动/);
          }
          for (const tool of [...contextTools,'period_set_status']) {
            const args = tool === 'period_set_status' ? {accountSetId,period:binding.scope.period,status:'closed'} : {accountSetId};
            const reply = await call(live,tool,args);
            assert.equal(reply.isError,true,reply.text);
            assert.equal(reply.structured.error,'finance_workbench_restart_required');
            assert.match(reply.structured.message,/工作台和宿主.*同一工作区.*重新启动/);
            assert.deepEqual(reply.requests,[]);
          }
          assert.deepEqual(requests,[]);
          assert.equal(existsSync(database),false);
        } finally {
          if(old.listening)await new Promise(resolve => old.close(resolve));
          renameSync(moved,database);
        }
        assert.deepEqual(await selected(live,accountSetId,'2026-01',1,1),[]);
      });
    });
    await t.test('工作台停服且未建账库时，查询失败并保留缺失的原路径', async () => {
      const missing = join(dir, 'absent', 'workbench.db');
      await withHost(workspace('missing', {dbPath:missing}), {}, async client => {
        for (const tool of contextTools) {
          for (const args of [{}, {accountSetId}]) {
            const reply = await call(client, tool, args);
            assert.equal(reply.isError, true, reply.text);
            assert.deepEqual(reply.requests, []);
            assert.equal(existsSync(missing), false);
          }
        }
      });
    });
    await t.test('工作区提供唯一的库路径和端口，重开的工作台与宿主读回原账套', async () => {
      // 只读模式在旧安装上必须显式指定数据目录，可防止错误回退到安装目录的默认账库。
      const fromWorkspace = {...env, WORKBENCH_DATABASE_MODE:'readonly', FINANCE_WORKSPACE:host.cwd};
      for (const key of ['FINANCE_DATABASE_PATH', 'WORKBENCH_DATA_DIR', 'PORT', 'HOST']) delete fromWorkspace[key];
      const resumed = await startWeb(dir, fromWorkspace);
      try {
        assert.equal(resumed.base, web.base);
        const set = await (await fetch(resumed.base + '/api/account-sets/' + accountSetId)).json();
        assert.equal(set.enterprise.enterpriseKey, selectedSet.enterprise.enterpriseKey);
        await withHost(host, {}, async client => {
          assert.deepEqual(await selected(client, accountSetId, '2026-01', 1, 1), []);
        });
      } finally {
        await resumed.close();
      }
    });
    await t.test('关闭工作台后按绑定读取现库且不改写账库', async () => {
      const signature = () => ['', '-wal'].map(suffix => {
        const file = database + suffix;
        return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
      });
      const before = signature();
      await withHost(bound, {}, async client => {
        assert.deepEqual(await selected(client, accountSetId, '2026-01', 1, 1), []);
      });
      assert.deepEqual(signature(), before);
    });
  } finally {
    await web.close();
    rmSync(dir, {recursive:true, force:true});
  }
});
