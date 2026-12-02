import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {callModelTool} from '../server/finance-model-adapter.mjs';
import {registerWorkbenchEndpoint} from '../server/workbench-endpoint-binding.mjs';
import {fixtureEnv, post, startServer, WORKBENCH} from './local-audit-http.test.mjs';

const transportFailure = {error:'backend_http_error', messageKey:'backend_http_error', retriable:false, outcome:'unknown'};
const tools = ['account_context','finance_context_resolve'];

test('允许进入模型校验的非法选择均在原生读取前失败', async () => {
  let reads = 0;
  const bound = {queryScope:{accountSetId:1,period:'2026-01'},executeRaw:() => { reads++; }};
  for (const name of tools) {
    for (const args of [{accountSetId:2,account_set_id:1}, {accountSetId:3,account_set_id:2}, {accountSetId:'bad'},
      {account_set_id:true}, {accountSetId:2,account_set_id:{}}, {account_set_id:['1']}]) {
      const reply = await callModelTool(name,args,bound);
      assert.equal(reply.ok,false);
      assert.ok(['account_set_id_conflict','account_set_id_invalid'].includes(reply.error.code));
    }
    for (const args of [{accountSetId:2},{accountSetId:'002'},{account_set_id:2},{accountSetId:2,account_set_id:'2'}]) {
      assert.equal((await callModelTool(name,args,bound)).error.code,'model_scope_mismatch');
    }
  }
  assert.equal(reads,0);
});

function padded(args, length) {
  const full = {...args, note:''};
  const n = length - JSON.stringify(full).length;
  // JSON 转义后的码元数与模型参数的字节预算分别核对。
  full.note = '\t'.repeat(Math.floor(n / 2)) + 'x'.repeat(n % 2);
  assert.equal(JSON.stringify(full).length, length);
  return full;
}

function modelSized(args, bytes, operationId) {
  const fields = {...args, note:''};
  const used = Object.entries(fields).reduce((sum, [key,value]) =>
    sum + Buffer.byteLength(key) + 8 + (typeof value === 'string' ? Buffer.byteLength(value) : 0), 8);
  return {...fields, note:'x'.repeat(bytes-used), operationId};
}

test('绑定的上下文查询保留鉴权、原请求大小、别名与目录分页的完整错误', async () => {
  const {root,env} = fixtureEnv('finance-context-errors-');
  for (const key of Object.keys(env)) if (/^(FINANCE_|WORKBENCH_|NODE_OPTIONS$|HOST$|PORT$)/i.test(key)) delete env[key];
  const data = join(root,'data'), database = join(data,'workbench.db'), workspace = join(root,'host');
  const trace = join(root,'received.jsonl'), bodies = join(root,'body-digests.jsonl'), guard = join(root,'synthetic-auth.cjs');
  writeFileSync(trace,'');
  writeFileSync(bodies,'');
  // 合成鉴权放在原工作台收件端。接受的请求继续由正式路由处理。
  writeFileSync(guard, `const {Server}=require('node:http'),{appendFileSync}=require('node:fs');
    const emit=Server.prototype.emit;
    Server.prototype.emit=function(event,...args) {
      const [req,res]=args;
      if (event==='request' && req.url.startsWith('/agent/model-tools/')) {
        const accepted=req.headers.authorization==='Bearer synthetic-context' || !req.headers.authorization;
        appendFileSync(process.env.CONTEXT_TEST_TRACE,JSON.stringify({path:req.url,accepted,length:Number(req.headers['content-length']),
          account:req.headers['x-workbench-expected-account-set'],enterprise:req.headers['x-workbench-expected-enterprise-key'],
          instance:req.headers['x-workbench-expected-database-instance']})+'\\n');
        if (!accepted) {res.writeHead(403).end();return true;}
        const operation=req.headers['x-workbench-operation-id'];
        if (req.headers['x-workbench-expected-account-set'] && operation?.startsWith('wire-')) {
          const hash=require('node:crypto').createHash('sha256');
          req.on('data',chunk=>hash.update(chunk));
          req.on('end',()=>appendFileSync(process.env.CONTEXT_TEST_BODIES,JSON.stringify({operation,sha256:hash.digest('hex')})+'\\n'));
        }
      }
      return Reflect.apply(emit,this,[event,...args]);
    };`);
  mkdirSync(data);
  const server = await startServer({root,env:{...env,HOST:'127.0.0.1',WORKBENCH_DATA_DIR:data,FINANCE_DATABASE_PATH:database,
    CONTEXT_TEST_TRACE:trace,CONTEXT_TEST_BODIES:bodies,NODE_OPTIONS:'--require '+JSON.stringify(guard.replaceAll('\\','/'))}});
  try {
    const period = '2026-01';
    for (const key of ['A','B']) {
      const enterpriseKey = 'SYNTHETIC-CONTEXT-'+key;
      const meta = {name:'合成企业'+key,start_period:period,accounting_standard:'小企业会计准则',profileId:'small-2011-basic-v1'};
      const response = await post(server,'/api/account-sets',{...meta,enterprise:{enterpriseKey}});
      assert.equal(response.status,201);
      const imported = await post(server,'/api/import/incremental',{mode:'append',accountSetId:response.body.id,
        source:{system:'model-wire-test',enterpriseKey},batchId:'batch-'+key,confirmNewBinding:true,dryRun:false,
        profileId:meta.profileId,payload:{account_set:meta,vouchers:[]}});
      assert.equal(imported.body.batch.status,'completed');
    }
    const seed = new DatabaseSync(database);
    function voucher(set, month) {
      const id = Number(seed.prepare(`INSERT INTO vouchers(account_set_id,period,voucher_date,word,number,summary,status,created_at)
        VALUES(?,?,?,'记',1,'合成收款','posted',?)`).run(set,month,month+'-03',month+'-03').lastInsertRowid);
      for (const [line,code,debit,credit] of [[1,'1002',12,0],[2,'3001',0,12]]) {
        seed.prepare('INSERT INTO voucher_entries(voucher_id,line_no,code,summary,debit,credit) VALUES(?,?,?,?,?,?)').run(id,line,code,'合成',debit,credit);
      }
      return String(id);
    }
    let own, future, other;
    try {
      own = voucher(1,period);
      future = voucher(1,'2026-02');
      other = voucher(2,period);
      // 模拟旧导入留下的损坏归属，同号账套不能代替批次企业核验。
      seed.prepare("UPDATE import_batches SET account_set_id=1 WHERE batch_id='batch-B'").run();
    } finally { seed.close(); }
    function boundConfig(cwd, databasePath, builtin, base=server.base) {
      const args = [join(WORKBENCH,'scripts/finance-host-config.mjs'),'--host','claude-code','--node',process.execPath,
        '--database',databasePath,'--api-base',base,'--out',cwd];
      if (builtin) args.push('--model-backend','builtin');
      execFileSync(process.execPath,args,{env,windowsHide:true});
      execFileSync(process.execPath,[join(cwd,'start-business-session.mjs'),'--account-set-id','1','--period',period,'--prepare-only'],
        {cwd,env,windowsHide:true});
      return JSON.parse(readFileSync(join(cwd,'.mcp.json'),'utf8')).mcpServers.finance;
    }
    const config = boundConfig(workspace,database,true);
    const oldWorkspace = join(root,'legacy-host'), legacyConfig = boundConfig(oldWorkspace,database,false);
    const scope = JSON.parse(readFileSync(config.env.FINANCE_BUSINESS_SESSION,'utf8')).scope;
    function http(name, args, headers={}) {
      return fetch(server.base+'/agent/model-tools/'+name,{method:'POST',headers:{'content-type':'application/json',
        authorization:'Bearer synthetic-context',...(args.operationId && {'X-Workbench-Operation-Id':args.operationId}),...headers},body:JSON.stringify(args)});
    }
    async function web(name, args) {
      const reply = await http(name,args);
      return reply.ok ? reply.json() : transportFailure;
    }
    const expectedHeaders = {'X-Workbench-Expected-Database-Instance':scope.databaseInstanceId,
      'X-Workbench-Expected-Enterprise-Key':scope.enterpriseKey,'X-Workbench-Expected-Account-Set':String(scope.accountSetId)};
    for (const [key,value] of Object.entries(expectedHeaders)) {
      const reply = await http('account_context',{accountSetId:2,account_set_id:1},{...expectedHeaders,[key]:value==='1'?'2':'other'});
      assert.equal(reply.status,409);
      assert.deepEqual(await reply.json(),{error:'finance_method_backend_identity_mismatch'});
    }
    const manual = await http('account_context',{accountSetId:2,account_set_id:1},expectedHeaders);
    assert.equal(manual.status,409);
    assert.deepEqual(await manual.json(),{error:'finance_method_backend_identity_mismatch'});
    for (const mode of ['builtin','good','legacy','wrong']) {
      const active = mode==='legacy' ? legacyConfig : config;
      const client = new McpStdioClient(active.args[0],{cwd:mode==='legacy' ? oldWorkspace : workspace,timeoutMs:45_000,
        env:{...env,...active.env,FINANCE_API_TOKEN:{builtin:'',good:'synthetic-context',legacy:'',wrong:'synthetic-wrong'}[mode]}}).start();
      async function call(name,args,expected) {
        const from = readFileSync(trace).length;
        const {result} = await client.rpc('tools/call',{name,arguments:args});
        const {structuredContent,content,isError} = result;
        assert.deepEqual(JSON.parse(content[0].text),structuredContent);
        const receipts = readFileSync(trace).subarray(from).toString().trim().split('\n').filter(Boolean).map(JSON.parse);
        assert.deepEqual(receipts, mode==='builtin'?[]:[{path:'/agent/model-tools/'+name,accepted:mode!=='wrong',account:name==='book_import_batch'?'batch/1':'1',length:Buffer.byteLength(JSON.stringify(args)),
          enterprise:scope.enterpriseKey,instance:scope.databaseInstanceId}]);
        if (expected) {
          assert.equal(Boolean(isError),mode==='wrong' || expected.ok!==true);
          assert.deepEqual(structuredContent,mode==='wrong'?transportFailure:expected);
        }
        if (['good','legacy'].includes(mode) && args.operationId?.startsWith('wire-') && JSON.stringify(args).length<=5_000_000) {
          const sent = readFileSync(bodies,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
          assert.deepEqual(sent.at(-1),{operation:args.operationId,
            sha256:createHash('sha256').update(JSON.stringify(args)).digest('hex')});
        }
        return structuredContent;
      }
      try {
        assert.equal((await client.initialize()).result.protocolVersion,'2025-06-18');
        for (const name of tools) {
          for (const args of [{accountSetId:1,account_set_id:2},{accountSetId:2,account_set_id:1,limit:1,offset:19,
            operationId:'wire-conflict-'+name,note:{source:'原始正文'}},
            {accountSetId:'bad'},{account_set_id:'bad',limit:3,offset:5,operationId:'wire-invalid-'+name},{accountSetId:2,account_set_id:'bad'},
            {offset:1_000_001},{account_set_id:'',offset:1_000_001},{account_set_id:'1',offset:1_000_001}]) {
            await call(name,args,await web(name,args));
          }
          const page = await call(name,{});
          if (mode==='wrong') assert.deepEqual(page,transportFailure);
          else {
            assert.equal(page.scope,'global');
            assert.deepEqual(page.projection.accountSetIds,[1]);
          }
          const scoped = await call(name,{accountSetId:1});
          for (const [i, selection] of [{},{accountSetId:''},{account_set_id:'01'},{accountSetId:'0001'}].entries()) {
            const expected = i<2 ? page : scoped;
            for (const length of [4_999_999,5_000_000,5_000_001]) {
              const args = padded({...selection,operationId:'wire-'+name+'-'+i+'-'+length},length);
              await call(name,args,length>5_000_000 ? transportFailure : expected);
            }
            for (const bytes of [4_194_303,4_194_304,4_194_305]) {
              const args = modelSized(selection,bytes,'wire-model-'+name+'-'+i+'-'+bytes);
              await call(name,args,bytes>4_194_304 ? await web(name,args) : expected);
            }
          }
        }
        for (const [args,length] of [[{accountSetId:1,account_set_id:2},5_000_001],
          [{account_set_id:'bad'},5_000_000],[{account_set_id:true},5_000_001]]) {
          const input = padded(args,length);
          await call('account_context',input,await web('account_context',input));
        }
        const aboveModelBudget = {accountSetId:2,account_set_id:1,note:'x'.repeat(4_200_000)};
        await call('account_context',aboveModelBudget,await web('account_context',aboveModelBudget));
        const entries = [{code:'1002',debit:12},{code:'3001',credit:12}];
        for (const [name,input] of [
          ['finance_query',{accountSetId:'0001',nodeId:'ledger.general',period,params:{code:'1002'}}],
          ['ledger_query',{accountSetId:'0001',code:'1002',period}],['account_list',{accountSetId:'0001',view:'index'}],
          ['opening_balance_get',{accountSetId:'0001'}],['period_list',{accountSetId:'0001'}],
          ['voucher_check',{accountSetId:'0001',entries}],['asset_list',{accountSetId:'0001'}],
          ['period_end_check',{accountSetId:'0001',period}],['book_import_batch',{batchId:'batch-A'}],
        ]) {
          const result = await call(name,{...input,operationId:'wire-b3-'+name});
          if (mode==='wrong') assert.deepEqual(result,transportFailure);
          else {
            assert.equal(result.ok,true,JSON.stringify(result));
            assert.equal(result.accountSetId,1);
          }
        }
        for (const [id,kind] of [[own,'own'],[future,'future'],[other,'other']]) {
          for (const view of [undefined,'check']) {
            const args = {accountSetId:'0001',nodeId:'voucher.detail',params:{voucherId:id,...(view && {view})},
              operationId:'wire-voucher-'+kind+'-'+(view ?? 'detail')};
            const result = await call('finance_query',args);
            if (mode==='wrong') assert.deepEqual(result,transportFailure);
            else if (kind==='own') {
              assert.equal(result.ok,true,JSON.stringify(result));
              assert.equal(result.projection.period,period);
              assert.equal(result.projection.voucherId,Number(id));
            } else assert.equal(result.error.code,'voucher_not_found');
          }
        }
        const foreign = await call('book_import_batch',{batchId:'batch-B',operationId:'wire-foreign-batch'});
        if (mode==='wrong') assert.deepEqual(foreign,transportFailure);
        else {
          assert.equal(foreign.error.code,'model_scope_mismatch');
          assert.equal(foreign.projection,undefined);
          assert.equal(foreign.localRef,undefined);
        }
      } finally { await client.close(); }
    }
    // 已登记旧端的原身份头只比较数值账套。即使本企业的数值正确，它也不能核验批次的企业。
    const selected = await web('account_context',{accountSetId:1});
    let batchExecutions = 0;
    const prior = createServer(async (req,res) => {
      if (req.headers.authorization!=='Bearer synthetic-context') return res.writeHead(403).end();
      let body = '';
      for await (const chunk of req) body += chunk;
      const args = JSON.parse(body);
      if (Number(req.headers['x-workbench-expected-account-set']) !== args.accountSetId) {
        return res.writeHead(409).end(JSON.stringify({error:'finance_method_backend_identity_mismatch'}));
      }
      if (req.url.endsWith('/book_import_batch')) batchExecutions++;
      res.writeHead(200).end(JSON.stringify(selected));
    });
    prior.listen(0,'127.0.0.1');
    await once(prior,'listening');
    const priorDb = new DatabaseSync(database,{readOnly:true});
    const unregister = registerWorkbenchEndpoint(prior.address(),priorDb);
    try {
      const cwd = join(root,'registered-prior');
      const host = boundConfig(cwd,database,false,'http://127.0.0.1:'+prior.address().port);
      for (const token of ['synthetic-context','synthetic-wrong']) {
        const mcp = new McpStdioClient(host.args[0],{cwd,env:{...env,...host.env,FINANCE_API_TOKEN:token}}).start();
        try {
          await mcp.initialize();
          const own = await mcp.call('account_context',{accountSetId:1});
          assert.deepEqual(own.structured,token==='synthetic-context' ? selected : transportFailure);
          for (const [tool,args] of [['account_context',{}],['book_import_batch',{accountSetId:1,batchId:'batch-A'}],
            ['book_import_batch',{accountSetId:1,batchId:'batch-B'}]]) {
            const reply = await mcp.call(tool,args);
            assert.equal(reply.structured.error,token==='synthetic-context'?'finance_workbench_restart_required':'backend_http_error');
          }
        } finally { await mcp.close(); }
      }
      assert.equal(batchExecutions,0);
    } finally {
      unregister();
      priorDb.close();
      const closed = once(prior,'close');
      prior.close();
      await closed;
    }
    // 两库内部身份及账套完全相同，只靠发送前的物理文件核对才能挡住错投。
    const clone = join(root,'clone.db'), legacy = join(root,'legacy');
    const source = new DatabaseSync(database,{readOnly:true});
    try { source.prepare('VACUUM INTO ?').run(clone); } finally { source.close(); }
    const copied = boundConfig(legacy,clone,false);
    assert.deepEqual(JSON.parse(readFileSync(copied.env.FINANCE_BUSINESS_SESSION,'utf8')).scope,scope);
    const wrongFile = new McpStdioClient(copied.args[0],{cwd:legacy,
      env:{...env,...copied.env,FINANCE_API_TOKEN:'synthetic-context'}}).start();
    try {
      await wrongFile.initialize();
      const before = readFileSync(trace).length;
      for (const name of tools) {
        const reply = await wrongFile.call(name,{accountSetId:2,account_set_id:1});
        assert.equal(reply.isError,true);
        assert.deepEqual(reply.structured,transportFailure);
      }
      assert.equal(readFileSync(trace).length,before);
    } finally { await wrongFile.close(); }
  } finally {
    await server.close();
    rmSync(root,{recursive:true,force:true});
  }
});
