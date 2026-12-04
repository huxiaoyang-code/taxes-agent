// 从两个已对账提交的归档启动实际 MCP，逐条校验源码引用及一整年的税务结果。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {annualInputs,checkAnnualInputs,months} from './annual-tax-materials.mjs';
import {call,payload,readJson,snapshot,withClient,withPayload,writeJson} from './refactor-baseline-case.mjs';
import {inspectPaper,sha} from './refactor-baseline-seal.mjs';

const bench = resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const runs = realpathSync(join(bench,'.agent-runs'));
assert.equal(process.argv.length,3,'需要当前工作树中已通过的相邻两版 Step 0 对账目录');
const baseline = realpathSync(resolve(process.argv[2]));
assert.equal(dirname(baseline),runs);
assert.match(basename(baseline),/^step0-[\w-]+$/);
const approved = readJson(join(bench,'test/fixtures/refactor-baseline/annual-tax-code-references.json'));
const paired = readJson(join(baseline,'result.json'));
assert.equal(paired.passed,true);
assert.equal(paired.previous,approved.previous);
assert.equal(paired.candidate,execFileSync('git',['rev-parse','HEAD'],{cwd:bench,encoding:'utf8'}).trim());
assert.equal(paired.fingerprintChanges.previousToCandidate.otherSQLiteFields.count,0);
assert.equal(Object.keys(approved.references).length,59);
const specials = ['baseline','prebook','tax_summary','vat_planning'];
const run = mkdtempSync(join(runs,'annual-tax-'));
const live = join(run,'live'), inputs = join(live,'inputs');
mkdirSync(inputs,{recursive:true});
mkdirSync(join(run,'hash-witnesses'));
const manifests = annualInputs(inputs,readJson(join(baseline,'scope.json')));
const inputInventorySha256 = checkAnnualInputs(inputs);

async function contracts(client) {
  const tools = await client.rpc('tools/list');
  const catalog = await call(client,'finance_record_contract',{});
  const types = payload(catalog).recordTypes.map(row=>row.recordType);
  assert.equal(types.length,approved.totalRecordTypes);
  assert.equal(new Set([...types,...specials]).size,types.length+specials.length);
  const guides = {};
  for (const type of [...types,...specials]) {
    const reply = await call(client,'finance_record_contract',{recordType:type});
    // 专项契约沿用各自的原始文本格式；compareContracts 会逐字比较完整回包。
    assert.equal(reply.result?.isError===true,false,type);
    assert.equal(reply.result?.structuredContent?.recordType,type);
    guides[type] = reply;
  }
  const errors = {};
  for (const [type,code] of [['synthetic_unknown','finance_record_type_unknown'],['__synthetic_unknown__','finance_input_invalid']]) {
    const reply = await call(client,'finance_record_contract',{recordType:type});
    assert.equal(reply.result?.isError,true,type);
    assert.equal(reply.result.structuredContent.error,code,type);
    errors[type] = reply;
  }
  return {tools,catalog,guides,errors};
}

async function fiscalYear(repo,client) {
  async function workpaper(tool,args,annual=false) {
    const reply = await call(client,tool,args);
    const checked = inspectPaper(repo,join(live,'audit'),payload(reply),annual);
    assert.ok(checked.inventory.some(item=>item.path===basename(approved.from)));
    if (repo===join(baseline,'source-candidate')) assert.ok(checked.inventory.some(item=>item.path===basename(approved.to)));
    return {summary:withPayload(reply,checked.summary),paper:checked.paper};
  }
  const periods = {};
  for (const [i,period] of months.entries()) {
    periods[period] = await workpaper('finance_workpaper',{manifestPath:manifests[i]});
  }
  const annual = await workpaper('finance_annual_workpaper',{manifestPaths:manifests},true);
  const gap = await call(client,'finance_annual_workpaper',{manifestPaths:manifests.filter((_,i)=>i!==5)});
  assert.equal(payload(gap,{error:true}).error,'agency_annual_period_gap');
  return {periods,annual,gap};
}

async function exercise(label) {
  const repo = join(baseline,'source-'+label), dir = join(run,label);
  mkdirSync(dir);
  cpSync(join(baseline,'seed'),join(live,'data'),{recursive:true,force:false,errorOnExist:true});
  const db = join(live,'data/workbench.db'), initial = snapshot(db);
  const contract = await withClient(repo,live,'record-contracts',contracts);
  const year = await withClient(repo,live,'annual-parity',client=>fiscalYear(repo,client));
  const final = snapshot(db);
  assert.deepEqual(final,initial,'出具底稿或读取契约改变了 SQLite');
  checkAnnualInputs(inputs);
  writeJson(join(dir,'contracts.json'),contract);
  writeJson(join(dir,'year.json'),year);
  writeJson(join(dir,'sqlite-final.json'),final);
  for (const name of ['audit','data']) renameSync(join(live,name),join(dir,name));
  return {repo,contract,year,final};
}

function compareContracts(before,after) {
  const old = before.contract, current = after.contract;
  for (const key of ['tools','catalog','errors']) assert.deepEqual(current[key],old[key],key);
  assert.deepEqual(Object.keys(current.guides),Object.keys(old.guides));
  const oldLines = readFileSync(join(before.repo,'06-workbench',approved.from),'utf8').split(/\r?\n/);
  const newLines = readFileSync(join(after.repo,'06-workbench',approved.to),'utf8').split(/\r?\n/);
  const changed = [];
  for (const [recordType,reply] of Object.entries(old.guides)) {
    const position = approved.references[recordType];
    if (!position) {
      assert.deepEqual(current.guides[recordType],reply,recordType);
      continue;
    }
    const {index,line} = position, allowed = structuredClone(payload(reply));
    assert.deepEqual(allowed.codeReferences[index],{path:approved.from,line},recordType);
    assert.ok(oldLines[line-1].includes("'"+recordType+"'"),recordType);
    assert.equal(newLines[line-1],oldLines[line-1],recordType);
    allowed.codeReferences[index].path = approved.to;
    assert.deepEqual(current.guides[recordType],withPayload(reply,allowed),recordType);
    changed.push({recordType,index,line,from:approved.from,to:approved.to});
  }
  assert.deepEqual(changed.map(row=>row.recordType).sort(),Object.keys(approved.references).sort());
  return changed;
}

const report = {passed:false,previous:paired.previous,candidate:paired.candidate,baseline:basename(baseline),inputInventorySha256};
try {
  const before = await exercise('previous'), after = await exercise('candidate');
  report.changed = compareContracts(before,after);
  assert.deepEqual(after.year,before.year,'月度、年度、缺月的完整回包或底稿发生变化');
  assert.deepEqual(after.final,before.final,'年度合成库终态有差异');
  const year = after.year.annual.paper;
  const tax = year.obligations.find(row=>row.obligationId==='corporate_income');
  const adjustment = year.yearEndAdjustments.find(row=>row.obligationId==='corporate_income');
  report.annual = {months:year.periodCalculations.length,vouchers:year.accounting.historicalVouchers.length+year.accounting.vouchers.length,
    profit:year.accounting.yearProfitBeforeTax,taxableBase:tax.taxableBaseDerived,due:tax.due,accrued:adjustment.prepaymentAccrued,
    adjustment:adjustment.adjustment,carryBalances:year.nextYearCarryState.balanceAmounts.length,missingJune:payload(after.year.gap,{error:true}).error};
  assert.deepEqual(report.annual,{months:12,vouchers:9,profit:'19000.00',taxableBase:'20100.00',due:'1005.00',accrued:'950.00',
    adjustment:'55.00',carryBalances:7,missingJune:'agency_annual_period_gap'});
  report.nativeTypes = approved.totalRecordTypes;
  report.specials = specials;
  report.contractErrors = Object.fromEntries(Object.entries(after.contract.errors).map(([type,reply])=>[type,reply.result.structuredContent.error]));
  report.differences = {paths:report.changed.length,lines:0,otherContractFields:0,annualAndMissingMonth:0,sqlite:0};
  report.artifacts = Object.fromEntries(['previous','candidate'].map(label=>[label,Object.fromEntries(
    ['contracts.json','year.json','sqlite-final.json'].map(name=>[name,sha(readFileSync(join(run,label,name)))]))]));
  report.passed = true;
} catch (error) {
  report.error = error.message.slice(0,1500);
  throw error;
} finally {
  writeJson(join(run,'report.json'),report);
  console.log(join(run,'report.json'));
}
