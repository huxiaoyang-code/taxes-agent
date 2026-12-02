import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {callModelTool, matchesBoundModelAccount} from '../server/finance-model-adapter.mjs';
import {fixtureEnv, post, startServer, WORKBENCH} from './local-audit-http.test.mjs';

const transportFailure = {error:'backend_http_error', messageKey:'backend_http_error', retriable:false, outcome:'unknown'};
const tools = ['account_context','finance_context_resolve'];

test('允许进入模型校验的非法选择均在原生读取前失败', async () => {
  let reads = 0;
  for (const name of tools) {
    for (const args of [{accountSetId:2,account_set_id:1}, {accountSetId:3,account_set_id:2}, {accountSetId:'bad'},
      {account_set_id:true}, {accountSetId:2,account_set_id:{}}, {account_set_id:['1']}]) {
      assert.equal(matchesBoundModelAccount(name,args,1),true);
      const reply = await callModelTool(name,args,{executeRaw:() => { reads++; }});
      assert.equal(reply.ok,false);
      assert.ok(['account_set_id_conflict','account_set_id_invalid'].includes(reply.error.code));
    }
    for (const args of [{},{accountSetId:2},{accountSetId:'002'},{account_set_id:2},{accountSetId:2,account_set_id:'2'}]) {
      assert.equal(matchesBoundModelAccount(name,args,1),false);
    }
  }
  assert.equal(matchesBoundModelAccount('ledger_query',{accountSetId:2,account_set_id:1},1),false);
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
        const accepted=req.headers.authorization==='Bearer synthetic-context';
        appendFileSync(process.env.CONTEXT_TEST_TRACE,JSON.stringify({path:req.url,accepted,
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
      const response = await post(server,'/api/account-sets',{name:'合成企业'+key,start_period:period,
        enterprise:{enterpriseKey:'SYNTHETIC-CONTEXT-'+key},profileId:'small-2011-basic-v1'});
      assert.equal(response.status,201);
    }
    function boundConfig(cwd, databasePath, builtin) {
      const args = [join(WORKBENCH,'scripts/finance-host-config.mjs'),'--host','claude-code','--node',process.execPath,
        '--database',databasePath,'--api-base',server.base,'--out',cwd];
      if (builtin) args.push('--model-backend','builtin');
      execFileSync(process.execPath,args,{env,windowsHide:true});
      execFileSync(process.execPath,[join(cwd,'start-business-session.mjs'),'--account-set-id','1','--period',period,'--prepare-only'],
        {cwd,env,windowsHide:true});
      return JSON.parse(readFileSync(join(cwd,'.mcp.json'),'utf8')).mcpServers.finance;
    }
    const config = boundConfig(workspace,database,true);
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
    for (const mode of ['builtin','good','wrong']) {
      const client = new McpStdioClient(config.args[0],{cwd:workspace,timeoutMs:45_000,
        env:{...env,...config.env,FINANCE_API_TOKEN:{builtin:'',good:'synthetic-context',wrong:'synthetic-wrong'}[mode]}}).start();
      async function call(name,args,expected) {
        const from = readFileSync(trace).length;
        const {result} = await client.rpc('tools/call',{name,arguments:args});
        const {structuredContent,content,isError} = result;
        assert.deepEqual(JSON.parse(content[0].text),structuredContent);
        const receipts = readFileSync(trace).subarray(from).toString().trim().split('\n').filter(Boolean).map(JSON.parse);
        assert.deepEqual(receipts, mode==='builtin'?[]:[{path:'/agent/model-tools/'+name,accepted:mode==='good',account:'1',
          enterprise:scope.enterpriseKey,instance:scope.databaseInstanceId}]);
        if (expected) {
          assert.equal(isError,true);
          assert.deepEqual(structuredContent,mode==='wrong'?transportFailure:expected);
        }
        if (mode==='good' && args.operationId?.startsWith('wire-')) {
          const sent = readFileSync(bodies,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
          assert.deepEqual(sent.filter(row=>row.operation===args.operationId),[{operation:args.operationId,
            sha256:createHash('sha256').update(JSON.stringify(args)).digest('hex')}]);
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
        }
        for (const [args,length] of [[{accountSetId:1,account_set_id:2},5_000_001],
          [{account_set_id:'bad'},5_000_000],[{account_set_id:true},5_000_001]]) {
          const input = padded(args,length);
          await call('account_context',input,await web('account_context',input));
        }
        const aboveModelBudget = {accountSetId:2,account_set_id:1,note:'x'.repeat(4_200_000)};
        await call('account_context',aboveModelBudget,await web('account_context',aboveModelBudget));
      } finally { await client.close(); }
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
