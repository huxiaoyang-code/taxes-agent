// 冻结主线 A 为标准答案，在同一份合成输入、同一数据库初态上重放各版本。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync,cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,renameSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,join,relative,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs,isDeepStrictEqual} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {unzipSync} from 'fflate';
import {call,childEnv,details,makeInputs,payload,readAndPost,readJson,snapshot,withClient,withPayload,writeJson} from '../test/helpers/refactor-baseline-case.mjs';
import {inspectPaper,sha,verifyPostingEvidence} from '../test/helpers/refactor-baseline-seal.mjs';
import {reconcileFingerprintChanges} from '../test/helpers/refactor-baseline-fingerprints.mjs';
import {suspendedBankTools,withoutSuspendedBankTools} from '../test/helpers/refactor-baseline-bank-tools.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here,'../..');
const workbench = join(root,'06-workbench');
const helper = join(workbench,'test/helpers/refactor-baseline-case.mjs');
const expected = readJson(join(workbench,'test/fixtures/refactor-baseline/expected.json'));
const {values} = parseArgs({options:{candidate:{type:'string',default:'HEAD'},'same-seal-as':{type:'string'},'changed-seal-from':{type:'string'},'disabled-bank-mcp':{type:'boolean'}}});
const changedSeal = values['changed-seal-from'] !== undefined;
assert.ok(!(changedSeal && values['same-seal-as'] !== undefined),'上一环只能指定一种封条预期');
const git = args => execFileSync('git',args,{cwd:root,maxBuffer:128*1024*1024});
function commit(ref) {
  const id = git(['rev-parse','--verify','--end-of-options',ref+'^{commit}']).toString().trim();
  assert.match(id,/^[a-f0-9]{40}$/);
  return id;
}
const base = commit(expected.baselineCommit), candidate = commit(values.candidate);
const previousRef = values['same-seal-as'] ?? values['changed-seal-from'];
const previous = previousRef === undefined ? null : commit(previousRef);
const parent = join(workbench,'.agent-runs');
mkdirSync(parent,{recursive:true});
const run = mkdtempSync(join(parent,'step0-'));
mkdirSync(join(run,'hash-witnesses'));
console.log('Step 0 合成对账目录 ' + run);
function extractRevision(id, label) {
  const dir = join(run,label);
  mkdirSync(dir);
  const archive = unzipSync(git(['archive','--format=zip',id,'05-reconstruction','06-workbench/server',
    '06-workbench/scripts','06-workbench/package.json','06-workbench/package-lock.json','plugins/finance']));
  for (const [name,bytes] of Object.entries(archive)) {
    if (name.endsWith('/')) continue;
    const path = resolve(dir,name), part = relative(dir,path);
    assert.ok(part && !part.startsWith('..') && !isAbsolute(part));
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,bytes,{flag:'wx'});
  }
  const lock = path=>JSON.stringify(readJson(path));
  assert.equal(lock(join(dir,'06-workbench/package-lock.json')),lock(join(workbench,'package-lock.json')),'候选与验收环境的依赖锁有变动');
  return dir;
}

const live = join(run,'live'), seed = join(run,'seed'), dbFile = join(live,'data/workbench.db');
mkdirSync(live);
const baselineRepo = extractRevision(base,'source-A');
const report = {base,candidate,node:process.version,fixture:expected.fixture,rounds:{},comparisons:{},seals:{}};
const reportPath = join(run,'result.json');

function freshDatabase() {
  assert.ok(!existsSync(join(live,'data')) && !existsSync(join(live,'audit')));
  cpSync(seed,join(live,'data'),{recursive:true});
}
function finishRound(dir) {
  for (const name of ['data','audit']) renameSync(join(live,name),join(dir,name));
}
function checkPosted(target,page) {
  const db = new DatabaseSync(dbFile,{readOnly:true});
  try {
    const vouchers = db.prepare('SELECT id,account_set_id,period,voucher_date,status FROM vouchers ORDER BY id').all();
    assert.equal(vouchers.length,1);
    const [voucher] = vouchers;
    assert.equal(voucher.account_set_id,target.accountSetId);
    assert.equal(voucher.period,target.period);
    assert.equal(voucher.voucher_date,expected.posted.date);
    assert.equal(voucher.status,'posted');
    const entries = db.prepare('SELECT code,debit,credit FROM voucher_entries WHERE voucher_id=? ORDER BY line_no').all(voucher.id).map(e=>({...e}));
    assert.deepEqual(entries,page.rows[0].entries.map(({code,debit,credit})=>({code,debit,credit})));
    assert.deepEqual(entries,expected.posted.entries);
    return {date:voucher.voucher_date,status:voucher.status,entries};
  } finally {db.close();}
}
async function exercise(repo,label,fixture) {
  const dir = join(run,label);
  mkdirSync(dir);
  freshDatabase();
  const wire = await withClient(repo,live,'issue',async client=>{
    const list = await client.rpc('tools/list');
    assert.ok(Array.isArray(list.result?.tools));
    const monthly = await call(client,'finance_workpaper',{manifestPath:fixture.monthly});
    const annual = await call(client,'finance_annual_workpaper',{manifestPaths:fixture.manifests});
    return {list,monthly,annual};
  });
  writeJson(join(dir,'mcp.json'),wire);
  const raw = {tools:wire.list.result.tools,monthly:payload(wire.monthly),annual:payload(wire.annual)};
  const audit = join(live,'audit');
  const month = inspectPaper(repo,audit,raw.monthly);
  const year = inspectPaper(repo,audit,raw.annual,true);
  const reducedCount = expected.toolCount - suspendedBankTools.length;
  if (values['disabled-bank-mcp'] && label === 'candidate') assert.equal(raw.tools.length,reducedCount);
  else if (values['disabled-bank-mcp'] && label === 'previous') assert.ok([expected.toolCount,reducedCount].includes(raw.tools.length));
  else assert.equal(raw.tools.length,expected.toolCount);
  assert.equal(month.codeDigest,year.codeDigest);
  assert.deepEqual(month.inventory,year.inventory);
  assert.equal(raw.monthly.vouchers.count,expected.monthVouchers);
  assert.equal(raw.annual.vouchers.count,expected.annualVouchers);
  for (const [period,fields] of Object.entries(expected.ledgerAmounts)) {
    for (const [key,value] of Object.entries(fields)) assert.equal(raw[period].ledgerAmounts[key],value,period+'/'+key);
  }
  const {annualPages,pageWire,page,receiptWire,receipt,localValue} = await readAndPost(repo,live,fixture,raw.monthly,raw.annual);
  const posted = checkPosted(fixture.target,page);
  verifyPostingEvidence(live,localValue,raw.monthly);
  const sqlite = snapshot(dbFile);
  writeJson(join(dir,'sqlite-final.json'),sqlite);
  const summary = {monthly:withPayload(wire.monthly,month.summary),annual:withPayload(wire.annual,year.summary)};
  const papers = {monthly:month.paper,annual:year.paper};
  writeJson(join(dir,'summaries-compared.json'),summary);
  writeJson(join(dir,'papers-compared.json'),papers);
  writeJson(join(dir,'cold-post.json'),{annualPages,page:pageWire,receipt:receiptWire,localValue,posted});
  finishRound(dir);
  const paperHashes = [month.rawPaperSha256,year.rawPaperSha256];
  report.rounds[label] = {codeDigest:month.codeDigest,paperHashes,
    tools:raw.tools.length,monthlyVouchers:raw.monthly.vouchers.count,annualVouchers:raw.annual.vouchers.count,
    coldRead:page.provenance.recovery,posted,sqliteTables:Object.keys(sqlite.tables).length,sqliteRows:Object.values(sqlite.tables).reduce((n,t)=>n+t.rows.length,0),
    fileSha256:Object.fromEntries(['mcp.json','summaries-compared.json','papers-compared.json','sqlite-final.json','cold-post.json'].map(name=>[name,sha(readFileSync(join(dir,name)))]))};
  console.log(label + ' 重启读回且已入账');
  const comparableReceipt = {...receipt,localRef:'<已实际读回凭证的临时引用>'};
  return {dir,repo,raw,wire,summary,papers,paperHashes,tools:wire.list,sqlite,annualPages,page:pageWire,receipt:withPayload(receiptWire,comparableReceipt),localValue,codeDigest:month.codeDigest,inventory:month.inventory};
}

function difference(a,b) {
  const first = [];
  let count = 0;
  function visit(left,right,path) {
    if (Object.is(left,right)) return;
    if (left && right && typeof left === 'object' && typeof right === 'object' && Array.isArray(left) === Array.isArray(right)) {
      for (const key of new Set([...Object.keys(left),...Object.keys(right)])) visit(left[key],right[key],path+'/'+key);
      return;
    }
    count++;
    if (first.length<20) first.push(path);
  }
  visit(a,b,'');
  return {count,first};
}
function compare(a,b,label) {
  const result = {};
  let expectedList = a.tools;
  if (values['disabled-bank-mcp'] && ['candidate','previousToCandidate'].includes(label)) {
    const tools = withoutSuspendedBankTools(a.tools.result.tools,{alreadyDisabledAllowed:label === 'previousToCandidate'});
    expectedList = {...a.tools,result:{...a.tools.result,tools}};
    report.bankToolAvailability ??= {};
    report.bankToolAvailability[label] = {before:a.tools.result.tools.length,after:b.tools.result.tools.length,
      removed:a.tools.result.tools.filter(tool=>!tools.includes(tool)).map(tool=>tool.name),rawDifference:difference(a.tools,b.tools)};
  }
  for (const key of ['summary','papers','sqlite','tools','annualPages','page','receipt','localValue']) {
    result[key] = difference(key === 'tools' ? expectedList : a[key],b[key]);
  }
  if (a.codeDigest === b.codeDigest) {
    result.rawSummaries = difference({...a.wire,list:expectedList},b.wire);
    result.rawPaperHashes = difference(a.paperHashes,b.paperHashes);
  }
  report.comparisons[label] = result;
  const failed = Object.entries(result).filter(([,v])=>v.count);
  return failed;
}
function requireParity(a,b,label) {
  const failed = compare(a,b,label);
  assert.ok(!failed.length,label+' 对账差异 '+JSON.stringify(failed));
}
function requireSealedParity(a,b,label) {
  assert.notEqual(a.codeDigest,b.codeDigest,'只有实际封条换版才可解释指纹差异');
  const failed = compare(a,b,label);
  const {normalized,local,report:proof} = reconcileFingerprintChanges(a,b,join(run,'hash-witnesses'));
  proof.otherSQLiteFields = difference(a.sqlite,normalized);
  proof.otherLocalReceiptFields = difference(a.localValue,local);
  report.fingerprintChanges ??= {};
  report.fingerprintChanges[label] = proof;
  assert.deepEqual(proof.unexplained,[],'存在无法从封条推导的 SQLite 变化');
  assert.equal(proof.otherSQLiteFields.count,0,'其余 SQLite 终态有差异');
  assert.equal(proof.otherLocalReceiptFields.count,0,'其余入账回执字段有差异');
  assert.deepEqual(failed.filter(([key])=>key!=='sqlite' && key!=='localValue'),[],'摘要、底稿或外部回包有差异');
}
async function checkOld(repo,label,reference,currentDigest,fixture) {
  const dir = join(run,label+'-old');
  mkdirSync(dir);
  freshDatabase();
  cpSync(join(reference.dir,'audit'),join(live,'audit'),{recursive:true});
  const before = snapshot(dbFile);
  const statuses = {}, responses = {};
  await withClient(repo,live,'old-read',async client=>{
    for (const [kind,period] of [['monthly',fixture.target.period],['annual','2026-12']]) {
      const summary = reference.raw[kind], paper = join(live,'audit/artifacts',summary.evidence.callRef,'workpaper.json');
      const oldHash = sha(readFileSync(paper));
      assert.equal(oldHash,summary.evidence.result.sha256);
      const reply = await details(client,{...fixture.target,period},summary);
      responses[kind] = reply;
      if (currentDigest !== reference.codeDigest) {
        assert.equal(payload(reply,{error:true}).error,'finance_details_version_changed');
        statuses[kind] = 'finance_details_version_changed';
      } else {
        const result = payload(reply);
        assert.equal(result.provenance.callId,summary.evidence.callRef);
        assert.ok(result.rows.length>0);
        statuses[kind] = 'readable';
      }
      assert.equal(sha(readFileSync(paper)),oldHash);
    }
  });
  assert.ok(isDeepStrictEqual(before,snapshot(dbFile)),'查旧底稿改变了账库');
  writeJson(join(dir,'old-receipts.json'),{statuses,responses});
  finishRound(dir);
  report.seals[label] = statuses;
  return responses;
}

try {
  const scope = JSON.parse(execFileSync(process.execPath,[helper,'--seed',baselineRepo],{cwd:live,env:childEnv(live,'seed'),encoding:'utf8'}).trim());
  renameSync(join(live,'data'),seed);
  // 初始化审计如产生附属文件，连同种子保留；各轮正式签发使用空的调用记录目录。
  if (existsSync(join(live,'audit'))) renameSync(join(live,'audit'),join(run,'seed-audit'));
  const fixture = makeInputs(live,scope);
  const inputs = join(live,'inputs');
  const inventory = readdirSync(inputs).sort().map(name=>({name,sha256:sha(readFileSync(join(inputs,name)))}));
  const checkInputs = () => {
    assert.deepEqual(readdirSync(inputs).sort(),inventory.map(file=>file.name));
    for (const file of inventory) assert.equal(sha(readFileSync(join(inputs,file.name))),file.sha256,file.name);
  };
  report.inputInventorySha256 = sha(JSON.stringify(inventory));
  assert.equal(report.inputInventorySha256,expected.inputInventorySha256);
  writeJson(join(run,'input-inventory.json'),inventory);
  writeJson(join(run,'scope.json'),scope);
  const a = await exercise(baselineRepo,'A0',fixture);
  const repeat = await exercise(baselineRepo,'A1',fixture);
  requireParity(a,repeat,'A1');
  const oldReadable = await checkOld(baselineRepo,'A0',a,a.codeDigest,fixture);
  const control = extractRevision(base,'source-control');
  appendFileSync(join(control,'06-workbench/server/agency-tax-rules.mjs'),'\n// Step 0 合成版本对照。\n');
  const changed = await exercise(control,'seal-control',fixture);
  assert.notEqual(changed.codeDigest,a.codeDigest,'对照样本必须触发现有版本封条');
  const oldRejected = await checkOld(control,'seal-control',a,changed.codeDigest,fixture);
  // 保留 Step 0 的整库严格反例，再逐个验证新版验收口径允许的指纹。
  const detected = compare(a,changed,'seal-control');
  assert.deepEqual(detected.map(([area])=>area),['sqlite','localValue']);
  const controlDiff = report.comparisons['seal-control'];
  assert.deepEqual(controlDiff.localValue.first,['/postingEvidenceDigest']);
  const affected = controlDiff.sqlite.first.map(path=>{
    const [,prefix,table,rows,,column] = path.split('/');
    assert.equal(prefix,'tables');
    assert.equal(rows,'rows');
    return table+'.'+a.sqlite.tables[table].columns[Number(column)];
  });
  const expectedCells = ['audit_operations.receipt_json','business_memory_component_migrations.backup_sha256',
    'business_memory_state.fingerprint','business_memory_state.source_state_json',
    ...Array(3).fill(['business_memory_cases.content_json','business_memory_cases.content_digest']).flat()];
  assert.equal(controlDiff.sqlite.count,expectedCells.length);
  assert.deepEqual(affected.sort(),expectedCells.sort());
  report.seals['seal-control'].sqliteColumns = affected;
  report.seals['seal-control'].strictGate = 'rejected';
  requireSealedParity(a,changed,'seal-control');
  const repo = extractRevision(candidate,'source-candidate');
  const result = await exercise(repo,'candidate',fixture);
  const oldCandidate = await checkOld(repo,'candidate',a,result.codeDigest,fixture);
  const oldDiff = difference(result.codeDigest === a.codeDigest ? oldReadable : oldRejected,oldCandidate);
  report.seals.candidate.responseDiff = oldDiff;
  assert.equal(oldDiff.count,0,'旧月底稿及年度底稿读回差异 '+JSON.stringify(oldDiff));
  if (result.codeDigest === a.codeDigest) requireParity(a,result,'candidate');
  else requireSealedParity(a,result,'candidate');
  if (previous) {
    report.previous = previous;
    const prior = await exercise(extractRevision(previous,'source-previous'),'previous',fixture);
    if (changedSeal) requireSealedParity(prior,result,'previousToCandidate');
    else {
      assert.equal(result.codeDigest,prior.codeDigest,'本环改变了预期沿用的底稿封条');
      requireParity(prior,result,'previousToCandidate');
    }
    const priorRead = await checkOld(prior.repo,'previous',prior,prior.codeDigest,fixture);
    const currentRead = await checkOld(repo,'previous-in-candidate',prior,result.codeDigest,fixture);
    const delta = difference(changedSeal ? oldRejected : priorRead,currentRead);
    report.seals['previous-in-candidate'].responseDiff = delta;
    assert.equal(delta.count,0,'上一环的月底稿、年度底稿在本环读回有差异');
  }
  checkInputs();
  report.passed = true;
} catch(error) {
  report.passed = false;
  report.error = error.message;
  throw error;
} finally {
  writeJson(reportPath,report);
  console.log('对账报告 ' + reportPath);
}
