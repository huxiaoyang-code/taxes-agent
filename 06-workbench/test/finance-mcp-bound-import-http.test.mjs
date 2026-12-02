import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {savePostingReview} from '../server/posting-evidence-guard.mjs';
import {registerWorkbenchEndpoint} from '../server/workbench-endpoint-binding.mjs';
import {fixtureEnv, post, startServer, WORKBENCH} from './local-audit-http.test.mjs';

const period = '2026-01';
const profileId = 'small-2011-basic-v1';
const meta = {name:'合成导入甲', start_period:period, accounting_standard:'小企业会计准则'};
const company = label => ({enterpriseKey:'SYNTHETIC-IMPORT-'+label});
const createA = {name:meta.name, start_period:period, enterprise:company('A'), profileId, operationId:'initial-create-A'};
const legacyB = {enterprise:company('B'), profileId, payload:{account_set:{...meta,name:'合成导入乙'},vouchers:[]},
  dryRun:false, operationId:'initial-legacy-B'};
const append = (label, id, batchId) => ({source:{system:'synthetic-import',...company(label)}, accountSetId:id, batchId,
  mode:'append', confirmNewBinding:true, dryRun:false, profileId, payload:{account_set:meta,vouchers:[]}});
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('已绑定的旧配置和带令牌宿主经原工作台建账、重放与追加，只操作启动账库及本企业批次', async () => {
  const {root,env} = fixtureEnv('finance-import-http-');
  for (const key of Object.keys(env)) if (/^(FINANCE_|WORKBENCH_|NODE_OPTIONS$|HOST$|PORT$)/i.test(key)) delete env[key];
  const data = join(root,'data'), database = join(data,'workbench.db');
  mkdirSync(data);
  const auth = join(root,'synthetic-auth.cjs'), trace = join(root,'requests.jsonl');
  writeFileSync(trace,'');
  // 在工作台实际收件处加合成鉴权。通过鉴权的原请求继续走相同的生产入口。
  writeFileSync(auth,`const {Server}=require('node:http'),{appendFileSync}=require('node:fs'),{createHash}=require('node:crypto');
    const emit=Server.prototype.emit;
    Server.prototype.emit=function(event,...args) {
      const [req,res]=args;
      if (event==='request' && req.url.startsWith('/agent/model-tools/')) {
        const credential=req.headers.authorization;
        const accepted=credential===undefined || credential==='Bearer synthetic-import';
        const row={name:req.url.slice('/agent/model-tools/'.length), operation:req.headers['x-workbench-operation-id'],
          account:req.headers['x-workbench-expected-account-set'], accepted, token:credential!==undefined};
        const hash=createHash('sha256');
        let digest;
        function record() {
          if (!digest || !res.writableFinished) return;
          appendFileSync(process.env.BOUND_IMPORT_TRACE,JSON.stringify({...row,status:res.statusCode,digest})+'\\n');
          digest=undefined;
        }
        req.on('data',chunk=>hash.update(chunk));
        req.on('end',()=>{digest=hash.digest('hex');record();});
        res.once('finish',record);
        if (!accepted) {req.on('end',()=>res.writeHead(403).end());return true;}
      }
      return Reflect.apply(emit,this,[event,...args]);
    };`);
  const web = await startServer({root,env:{...env,HOST:'127.0.0.1',WORKBENCH_DATA_DIR:data,FINANCE_DATABASE_PATH:database,
    BOUND_IMPORT_TRACE:trace,NODE_OPTIONS:'--require '+JSON.stringify(auth.replaceAll('\\','/'))}});
  const traceRows = () => readFileSync(trace,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
  async function receivedCall(call,name,body,status) {
    const count = traceRows().length;
    const reply = await call(name,body);
    const rows = traceRows();
    assert.equal(rows.length,count+1,name+' 应到达原工作台一次。'+reply.text);
    const last = rows.at(-1);
    assert.deepEqual([last.name,last.status,last.digest],[name,status,digest(body)]);
    return reply;
  }
  function host(label, id, {builtin=false, dbPath=database, endpoint=web.base}={}) {
    const cwd = join(root,label);
    const args = ['--host','claude-code','--node',process.execPath,'--database',dbPath,'--api-base',endpoint,'--out',cwd];
    if (builtin) args.push('--model-backend','builtin');
    execFileSync(process.execPath,[join(WORKBENCH,'scripts/finance-host-config.mjs'),...args],{env,windowsHide:true});
    execFileSync(process.execPath,[join(cwd,'start-business-session.mjs'),'--account-set-id',String(id),'--period',period,'--prepare-only'],
      {cwd,env,windowsHide:true});
    return {cwd,config:JSON.parse(readFileSync(join(cwd,'.mcp.json'),'utf8')).mcpServers.finance};
  }
  async function withClient({cwd,config}, token, action) {
    const mcp = new McpStdioClient(config.args[0],{cwd,env:{...env,...config.env,FINANCE_API_TOKEN:token}}).start();
    try {
      assert.equal((await mcp.initialize()).result.protocolVersion,'2025-06-18');
      await action((name,args)=>mcp.call(name,args));
    } finally { await mcp.close(); }
  }
  const db = new DatabaseSync(database,{readOnly:true});
  try {
    const a = await post(web,'/agent/model-tools/account_set_create',createA,createA.operationId);
    const b = await post(web,'/agent/model-tools/legacy_book_import',legacyB,legacyB.operationId);
    assert.equal(a.body.accountSetId,1,JSON.stringify(a.body));
    assert.equal(b.body.accountSetId,2,JSON.stringify(b.body));
    const foreign = append('B',2,'owned-by-B');
    assert.equal((await post(web,'/api/import/incremental',foreign)).status,201);
    const calleeA = host('token-a',1,{builtin:true}), calleeB = host('legacy-b',2);
    const snapshot = () => JSON.stringify({
      accounts:db.prepare('SELECT id,name FROM account_sets ORDER BY id').all(),
      enterprises:db.prepare('SELECT * FROM import_enterprise_account_sets ORDER BY account_set_id').all(),
      openings:db.prepare('SELECT * FROM opening_balances ORDER BY account_set_id,code').all(),
      vouchers:db.prepare('SELECT id,account_set_id,status FROM vouchers ORDER BY id').all(),
      batches:db.prepare('SELECT * FROM import_batches ORDER BY batch_id').all(),
      audit:db.prepare('SELECT operation_id,state FROM audit_operations ORDER BY operation_id,attempt').all(),
    });

    // 用原操作号核对已建账结果。正文省略 accountSetId 时不能给导入补上编号，或改变原操作指纹。
    for (const [bound,token,name,body,id] of [[calleeA,'synthetic-import','account_set_create',createA,1],
        [calleeB,'','legacy_book_import',legacyB,2],[calleeB,'synthetic-import','legacy_book_import',legacyB,2]]) {
      await withClient(bound,token,async call=>{
        const result = await receivedCall(call,name,body,200);
        assert.equal(result.structured.accountSetId,id,result.text);
        const received = traceRows().at(-1);
        assert.ok(received.account,'已绑定的兼容调用必须向原工作台证明账套');
        assert.equal(received.digest,digest(body));
        assert.equal(received.token,Boolean(token));
        assert.equal(received.accepted,true);
      });
    }

    // 追加支持历史编号别名。HTTP 仍收到原正文并按码元限额收件，模型再按参数快照字节预算核验。
    const {accountSetId,...preview} = append('A',1,'preview-A');
    const original = {...preview,account_set_id:'000'+accountSetId,dryRun:true};
    await withClient(calleeA,'synthetic-import',async call=>{
      for (const length of [5_000_000,5_000_001]) {
        const body = {...original,operationId:'http-size-'+length,note:''};
        const rest = length-JSON.stringify(body).length;
        body.note = '\t'.repeat(Math.floor(rest/2))+'x'.repeat(rest%2);
        const result = await call('book_import_incremental',body);
        assert.equal(JSON.stringify(body).length,length);
        if (length===5_000_000) assert.equal(result.structured.projection.status,'preview',result.text);
        else assert.equal(result.structured.error,'backend_http_error',result.text);
        assert.equal(traceRows().at(-1).digest,digest(body));
      }
      const over = {...original,batchId:foreign.batchId,note:'x'.repeat(4*1024*1024),operationId:'model-budget'};
      const result = await call('book_import_incremental',over);
      assert.equal(result.structured.error.code,'model_arguments_invalid',result.text);
      assert.equal(result.structured.applied,false);
      assert.equal(traceRows().at(-1).digest,digest(over));
    });

    const own = append('A',1,'approved-A');
    own.payload.vouchers.push({sourceVoucherId:'synthetic-voucher',period,date:'2026-01-15',word:'记',number:1,summary:'合成收款',
      entries:[{code:'1002',debit:27,credit:0},{code:'1001',debit:0,credit:27}]});
    const pendingOperation = randomUUID();
    await withClient(calleeA,'synthetic-import',async call=>{
      assert.equal((await call('book_import_incremental',{...own,operationId:pendingOperation})).isError,true);
    });
    const attempts = join(data,'posting-attempts');
    const [attempt] = readdirSync(attempts).filter(id=>/^[a-f0-9-]{36}$/.test(id) &&
      JSON.parse(readFileSync(join(attempts,id,'result.json'),'utf8')).operationId===pendingOperation);
    assert.ok(attempt,'合成凭证须先留存真正的待审依据');
    const review = savePostingReview(db,1,attempt,{operator:'合成复核会计',reason:'核对合成凭证借贷与日期'},'确认 '+attempt);
    const approved = {...own,operationId:review.approvedOperationId};
    const crossCompany = {source:{...own.source,...company('B')}};
    const foreignRequests = [
      ['account_set_create',{...createA,enterprise:company('C'),operationId:'foreign-create'}],
      ['legacy_book_import',{...legacyB,enterprise:company('C'),operationId:'foreign-import'}],
      ['book_import_incremental',{...approved,...crossCompany}],
      ['book_import_incremental',{...approved,enterprise:company('B')}],
      ['book_import_incremental',{...original,...crossCompany}],
      ['book_import_incremental',{...preview,account_set_id:'0002',dryRun:false}],
    ];
    const conflictingAliases = {...approved,...crossCompany,account_set_id:'0002'};
    const clone = join(root,'clone.db');
    db.prepare('VACUUM INTO ?').run(clone);
    const otherFile = host('other-file',1,{dbPath:clone});
    const before = snapshot();
    // 模拟地址核对后换到同实例、同企业的另一文件。接收者也须识别开库身份。
    const {scope} = JSON.parse(readFileSync(otherFile.config.env.FINANCE_BUSINESS_SESSION,'utf8'));
    const file = statSync(clone,{bigint:true});
    const mismatched = await fetch(web.base+'/agent/model-tools/book_import_incremental',{method:'POST',headers:{
      'content-type':'application/json','x-workbench-expected-database-instance':encodeURIComponent(scope.databaseInstanceId),
      'x-workbench-expected-enterprise-key':encodeURIComponent(scope.enterpriseKey),
      'x-workbench-expected-account-set':`import/${scope.accountSetId}/${file.dev}/${file.ino}`,
    }, body:JSON.stringify({...approved,dryRun:true})});
    assert.equal(mismatched.status,409);
    assert.equal((await mismatched.json()).error,'finance_method_backend_identity_mismatch');
    await withClient(calleeB,'',async call=>{
      const denied = await call('book_import_incremental',approved);
      assert.equal(denied.structured.error,'finance_memory_session_conflict',denied.text);
    });
    await withClient(otherFile,'synthetic-import',async call=>{
      const received = traceRows().length;
      for (const [name,args] of [['account_set_create',createA],['legacy_book_import',{...legacyB,enterprise:company('A')}],
          ['book_import_incremental',approved]]) {
        const result = await call(name,args);
        assert.equal(result.structured.error,'backend_http_error',result.text);
      }
      assert.equal(traceRows().length,received,'同实例同企业同编号的另一文件不能收到请求或审批凭据');
    });
    await withClient(calleeA,'synthetic-wrong',async call=>{
      for (const [name,args] of [['account_set_create',createA],['legacy_book_import',{...legacyB,enterprise:company('A')}],
          ['book_import_incremental',approved],['book_import_incremental',{...approved,batchId:foreign.batchId}],
          ...foreignRequests,['book_import_incremental',conflictingAliases]]) {
        const result = await receivedCall(call,name,args,403);
        assert.equal(result.structured.error,'backend_http_error',result.text);
      }
    });
    // 三个工具的嵌套企业冲突都在原工作台鉴权、接收原正文和模型快照预算之后判定。
    for (const [token,status] of [['synthetic-wrong',403],['synthetic-import',200]]) {
      await withClient(calleeA,token,async call=>{
        for (const [name,args] of foreignRequests.slice(0,3)) {
          const body = {...args,note:'x'.repeat(4*1024*1024)};
          const reply = await receivedCall(call,name,body,status);
          if (status===403) assert.equal(reply.structured.error,'backend_http_error',reply.text);
          else {
            assert.equal(reply.structured.error?.code,'model_arguments_invalid',reply.text);
            assert.equal(reply.structured.applied,false);
          }
        }
        const bytes = {...original,...crossCompany,operationId:'http-over-before-scope',note:''};
        const padding = 5_000_001-JSON.stringify(bytes).length;
        bytes.note = '\t'.repeat(Math.floor(padding/2))+'x'.repeat(padding%2);
        const over = await receivedCall(call,'book_import_incremental',bytes,status===403?403:400);
        assert.equal(over.structured.error,'backend_http_error',over.text);
        // 冻结版的顶层 camelCase 编号冲突仍由通用宿主预检返回。
        const count = traceRows().length;
        const conflict = await call('book_import_incremental',{...approved,accountSetId:2});
        assert.equal(conflict.structured.error,'finance_memory_session_conflict',conflict.text);
        assert.equal(traceRows().length,count);
      });
    }
    await withClient(calleeA,'',async call=>{
      const count = traceRows().length;
      for (const [name,args] of foreignRequests) {
        const denied = await call(name,args);
        assert.equal(denied.structured.error,'finance_memory_session_conflict',denied.text);
      }
      assert.equal(traceRows().length,count,'显式内置宿主在本地核对归属');
    });
    await withClient(calleeA,'synthetic-import',async call=>{
      for (const [name,args] of foreignRequests) {
        const denied = await receivedCall(call,name,args,200);
        assert.equal(denied.isError,true,denied.text);
        assert.equal(denied.structured.error,'finance_memory_session_conflict',denied.text);
      }
      const invalid = await receivedCall(call,'book_import_incremental',conflictingAliases,200);
      assert.equal(invalid.structured.error?.code,'account_set_id_conflict',invalid.text);
      assert.equal(invalid.structured.applied,false);
      for (const dryRun of [true,false]) {
        const args = {...approved,batchId:foreign.batchId,dryRun};
        const denied = await call('book_import_incremental',args);
        assert.equal(denied.structured.error.code,'model_scope_mismatch',denied.text);
        assert.equal(denied.structured.applied,false);
        assert.equal(denied.structured.localRef,null);
        assert.equal(traceRows().at(-1).digest,digest(args));
      }
      assert.equal(snapshot(),before,'被拒调用不得变更实际账户、批次、凭证或领域操作');
      const result = await call('book_import_incremental',approved);
      assert.equal(result.structured.accountSetId,1,result.text);
      assert.equal(result.structured.applied,true);
      assert.equal(traceRows().at(-1).digest,digest(approved));
      const posted = db.prepare('SELECT account_set_id,status FROM vouchers ORDER BY id').all();
      assert.deepEqual(posted.map(v=>[v.account_set_id,v.status]),[[1,'posted']]);
      assert.equal(db.prepare('SELECT state FROM audit_operations WHERE operation_id=?').get(review.approvedOperationId).state,'succeeded');
    });

    // 早期已登记工作台只识别数值范围头。它先鉴权，再核身份，写领域入口必须始终未执行。
    let oldWrites = 0, oldAuth = 0;
    const prior = createServer(async(req,res)=>{
      oldAuth++;
      if (req.headers.authorization!=='Bearer synthetic-import') return res.writeHead(403).end();
      let text = '';
      for await (const chunk of req) text += chunk;
      const id = Number(req.headers['x-workbench-expected-account-set']);
      if (!Number.isSafeInteger(id) || JSON.parse(text).accountSetId!==id) {
        return res.writeHead(409).end(JSON.stringify({error:'finance_method_backend_identity_mismatch'}));
      }
      oldWrites++;
      return res.writeHead(500).end();
    });
    prior.listen(0,'127.0.0.1');
    await once(prior,'listening');
    const release = registerWorkbenchEndpoint(prior.address(),db);
    try {
      const previous = host('previous',1,{endpoint:'http://127.0.0.1:'+prior.address().port});
      for (const [token,reason] of [['synthetic-import','finance_workbench_restart_required'],['wrong','backend_http_error']]) {
        await withClient(previous,token,async call=>{
          for (const [name,args] of [['account_set_create',createA],['legacy_book_import',{...legacyB,enterprise:company('A')}],
              ['book_import_incremental',approved],...foreignRequests.slice(0,3)]) {
            const result = await call(name,args);
            assert.equal(result.structured.error,reason,result.text);
          }
        });
      }
      assert.equal(oldAuth,12);
      assert.equal(oldWrites,0);
    } finally {
      release();
      const closed = once(prior,'close');
      prior.close();
      await closed;
    }
  } finally {
    db.close();
    await web.close();
    rmSync(root,{recursive:true,force:true});
  }
});
