// 同一套合成输入通过真实 stdio 和回环 HTTP 签发、重启读回、正式入账。
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {McpStdioClient} from '../../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {validateModelEnvelope} from '../../../05-reconstruction/codex/mcp/finance-mcp/finance-model-transport.mjs';

const enterpriseKey = 'SYNTHETIC-STEP0';
const clock = fileURLToPath(new URL('./refactor-baseline-clock.cjs', import.meta.url));
const witness = fileURLToPath(new URL('./refactor-baseline-hash-witness.cjs', import.meta.url));
export const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {flag:'wx'});
export const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

export function childEnv(live, stage, apiBase = 'http://127.0.0.1:1') {
  const env = {...process.env};
  for (const key of Object.keys(env)) {
    if (/^(FINANCE_|WORKBENCH_|STEP0_)|^NODE_OPTIONS$/i.test(key)) delete env[key];
  }
  return {...env, FINANCE_MCP_PROFILE:'direct', FINANCE_QUERY_DISCOVERY:'canonical', FINANCE_SKILL_DISCOVERY:'focused',
    HOST:'127.0.0.1', PORT:'0', WORKBENCH_DATA_DIR:join(live,'data'),
    FINANCE_DATABASE_PATH:join(live,'data','workbench.db'), FINANCE_AUDIT_DIR:join(live,'audit'),
    FINANCE_SOURCE_ROOT:join(live,'inputs'), FINANCE_API_BASE:apiBase, STEP0_FIXTURE_STAGE:stage,
    STEP0_HASH_WITNESSES:join(live,'..','hash-witnesses'),
    NODE_OPTIONS:[clock,witness].map(file=>'--require '+JSON.stringify(file.replaceAll('\\','/'))).join(' ')};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv[2], '--seed');
  assert.equal(process.env.STEP0_FIXTURE_STAGE, 'seed');
  assert.ok(!existsSync(process.env.FINANCE_DATABASE_PATH), '合成种子库必须是新库');
  const server = join(process.argv[3], '06-workbench/server');
  const accounting = await import(pathToFileURL(join(server,'accounting.mjs')));
  const {db} = await import(pathToFileURL(join(server,'db.mjs')));
  try {
    const set = accounting.createAccountSet({name:'Step 0 合成企业',profileId:'small-2011-basic-v1',start_period:'2026-01',enterprise:{enterpriseKey}});
    const instance = db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').get();
    console.log(JSON.stringify({accountSetId:set.id,databaseInstanceId:instance.instance_id,enterpriseKey,currency:'CNY'}));
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
}

export function makeInputs(live, scope) {
  const dir = join(live, 'inputs');
  mkdirSync(dir);
  const registration = {kind:'company',industry:'trade',profileId:'small-2011-basic-v1',businessStartDate:'2026-01-01',
    vatStatus:'general',vatPeriod:'monthly',vatReliefWaived:false,incomeLevyMethod:'actual_accounts',bookkeepingMethod:'double_entry'};
  const target = {accountSetId:scope.accountSetId, period:'2026-03'};
  const original = join(dir,'receipts.json');
  const months = Array.from({length:12}, (_, i) => '2026-' + String(i + 1).padStart(2,'0'));
  const receipts = months.map(period => ({date:period+'-15',net:'1000.00',tax:'90.00',gross:'1090.00'}));
  writeJson(original, {registration,receipts});
  function record(id, type, date, locator, fields) {
    return {id,type,date,enterpriseKey,businessIdentity:{issuerKey:'SYNTHETIC',documentNumber:id,event:type},
      originalRefs:[{originalId:'original',locator,extractionReason:'合成原件逐项列示'}],...fields};
  }
  const raw = (period, records) => ({version:'agency-raw-facts/1',scope:{...scope,period},records});
  writeJson(join(dir,'entity.json'),raw(months[0],[record('E','entity','2026-01-01','/registration',{entity:registration})]));
  const manifests = months.map((period, i) => {
    const receipt = receipts[i];
    const expense = record('F-'+period,'expense',receipt.date,'/receipts/'+i,{use:'sales',gross:receipt.gross,net:receipt.net,invoiceTax:receipt.tax,
      inputVatTreatment:'deductible',settlement:'unpaid',benefitPeriod:period,invoiceKind:'special',certifiedDate:receipt.date});
    const file = 'facts-'+period+'.json';
    writeJson(join(dir,file),raw(period,[expense]));
    const manifest = join(dir,'manifest-'+period+'.json');
    writeJson(manifest,{version:'agency-business-materials/1',scope:{...scope,period},
      originals:[{id:'original',path:'receipts.json'}],sources:[{path:'entity.json'},{path:file}]});
    return manifest;
  });
  return {target,original,monthly:manifests[2],manifests};
}

export async function withClient(repo, live, stage, action, apiBase) {
  const path = join(repo, '05-reconstruction/codex/mcp/finance-mcp/server.mjs');
  const env = childEnv(live,stage,apiBase);
  // McpStdioClient 会合并父环境。被隔离的键必须显式覆盖。
  for (const key of Object.keys(process.env)) if (!(key in env)) env[key] = undefined;
  const client = new McpStdioClient(path, {env,cwd:live,timeoutMs:60000}).start();
  try {await client.initialize('step0-functional-baseline'); return await action(client);}
  finally {await client.close();}
}

export function call(client,name,args) {
  return client.rpc('tools/call',{name,arguments:args});
}

export function payload(reply,{error=false}={}) {
  assert.equal(reply.jsonrpc,'2.0');
  assert.ok(reply.result,JSON.stringify(reply.error));
  assert.equal(reply.result.isError === true,error,reply.result.content?.[0]?.text?.slice(0,1200));
  const value = reply.result.structuredContent;
  assert.ok(value);
  assert.equal(reply.result.content[0].type,'text');
  assert.equal(reply.result.content[0].text,JSON.stringify(value,null,2),'MCP 文本与结构化内容不一致');
  return value;
}

// 只映射已验证的封条值或已实际解引用的随机票据，保留整包的元数据、附加内容和 JSON-RPC 外层。
export function withPayload(reply,value) {
  const result = structuredClone(reply);
  result.result.structuredContent = value;
  result.result.content[0].text = JSON.stringify(value,null,2);
  return result;
}

export function details(client, target, summary, offset=0, limit=1) {
  return call(client,'finance_workpaper_details',{target,artifactRef:summary.vouchers.detailRef,section:'vouchers',offset,limit});
}

async function withBackend(repo, live, action) {
  const child = spawn(process.execPath,[join(repo,'06-workbench/server/server.mjs')],{
    cwd:live,env:childEnv(live,'http'),windowsHide:true,stdio:['ignore','pipe','pipe']});
  const closed = once(child,'close');
  let diagnostic = '', stdout = '', timer;
  child.stderr.on('data',bytes => {diagnostic = (diagnostic + bytes).slice(-1500);});
  try {
    const url = await new Promise((accept,reject) => {
      timer = setTimeout(()=>reject(Error('合成 HTTP 启动超时 '+diagnostic)),30000);
      child.once('error',reject);
      child.once('exit',()=>reject(Error('合成 HTTP 提前退出 '+diagnostic)));
      child.stdout.on('data',bytes=>{
        stdout = (stdout + bytes).slice(-2000);
        const found = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
        if(found) accept('http://127.0.0.1:'+found[1]);
      });
    });
    clearTimeout(timer);
    return await action(url);
  } finally {clearTimeout(timer);child.kill();await closed;}
}

export async function readAndPost(repo, live, fixture, summary, annualSummary) {
  return withBackend(repo,live,url=>withClient(repo,live,'read-and-post',async client=>{
    const annualPages = [], total = annualSummary.vouchers.count, limit = 5;
    for (let offset=0;offset<total;offset+=limit) {
      const wire = await details(client,{...fixture.target,period:'2026-12'},annualSummary,offset,limit);
      const page = payload(wire);
      assert.equal(page.provenance.recovery,'verified_call_record');
      assert.equal(page.provenance.callId,annualSummary.evidence.callRef);
      assert.equal(page.total,total);
      assert.equal(page.offset,offset);
      assert.equal(page.rows.length,Math.min(limit,total-offset));
      assert.equal(page.nextOffset,offset+limit<total?offset+limit:null);
      annualPages.push(wire);
    }
    const pageWire = await details(client,fixture.target,summary);
    const page = payload(pageWire);
    assert.equal(page.provenance.callId,summary.evidence.callRef);
    assert.equal(page.provenance.recovery,'verified_call_record');
    const entries = page.rows[0].entries;
    assert.ok(entries.some(e=>e.debit>0) && entries.some(e=>e.credit>0));
    const mappings = [{inputPointer:'/voucher_date',parameterLabel:'凭证日期',transform:'identity',
      sources:[{path:fixture.original,jsonPointer:'/receipts/2/date'}]}];
    for (const [i,entry] of entries.entries()) {
      for (const field of ['debit','credit']) if (Number(entry[field])!==0) {
        mappings.push({inputPointer:'/entries/'+i+'/'+field,parameterLabel:'底稿金额',transform:'identity',
          sources:[{calculation:{artifactRef:summary.vouchers.detailRef,voucherIndex:0,entryIndex:i,field}}]});
      }
    }
    const receiptWire = await call(client,'voucher_create',{...fixture.target,voucher_date:'2026-03-15',status:'posted',
      summary:'合成费用入账',entries:entries.map(({code,debit,credit})=>({code,debit,credit})),
      businessEvidence:{businessLabel:'合成费用',method:'日期取原件、分录取已签发底稿',mappings}});
    const receipt = payload(receiptWire);
    assert.ok(validateModelEnvelope(receipt).ok);
    assert.equal(receipt.ok,true);
    assert.equal(receipt.applied,true);
    assert.equal(receipt.projection.status,'posted');
    assert.match(receipt.localRef,/^finref_[a-f0-9]{48}$/);
    const response = await fetch(url+'/api/finance-output/read',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({ref:receipt.localRef,accountSetId:fixture.target.accountSetId,operation:'voucher_create'})});
    assert.equal(response.status,200);
    const local = await response.json();
    assert.equal(local.channel,'local');
    assert.equal(local.value.id,receipt.projection.voucherId);
    return {annualPages,pageWire,page,receiptWire,receipt,localValue:local.value};
  },url));
}

export function snapshot(path) {
  const db = new DatabaseSync(path,{readOnly:true});
  const quote = text => '"' + text.replaceAll('"','""') + '"';
  try {
    db.exec('BEGIN');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
    const schema = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all();
    const rowidTables = new Set(db.prepare('PRAGMA main.table_list').all()
      .filter(table => table.wr === 0).map(table => table.name));
    const tables = {};
    for (const {name,type} of schema) if (type === 'table') {
      let fields = '*';
      if (rowidTables.has(name)) {
        const declared = new Set(db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(name).map(c => c.name.toLowerCase()));
        const alias = ['_rowid_','rowid','oid'].find(key => !declared.has(key));
        assert.ok(alias,'无法读取原生 rowid 的表 '+name);
        let label = '@sqlite-rowid';
        while (declared.has(label)) label += '_';
        fields += ', '+quote(alias)+' AS '+quote(label);
      }
      const stmt = db.prepare('SELECT '+fields+' FROM '+quote(name));
      stmt.setReadBigInts(true);
      stmt.setReturnArrays(true);
      const rows = stmt.all().map(row=>row.map(value=>typeof value==='bigint'?{integer:value.toString()}:
        ArrayBuffer.isView(value)?{blob:Buffer.from(value).toString('hex')}:value));
      rows.sort((a,b)=>Buffer.compare(Buffer.from(JSON.stringify(a)),Buffer.from(JSON.stringify(b))));
      tables[name]={columns:stmt.columns().map(c=>c.name),rows};
    }
    return {schema,journalMode:db.prepare('PRAGMA main.journal_mode').get().journal_mode,
      userVersion:db.prepare('PRAGMA user_version').get().user_version,
      applicationId:db.prepare('PRAGMA application_id').get().application_id,tables};
  } finally {db.close();}
}
