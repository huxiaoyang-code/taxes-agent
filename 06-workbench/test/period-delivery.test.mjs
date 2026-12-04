import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,renameSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import ExcelJS from 'exceljs';
import {syntheticVoucherEvidence} from './helpers/synthetic-posting-evidence.mjs';
import {join} from 'node:path';
import {createContext,writeBundle} from '../../05-reconstruction/codex/hosts/shared/config.mjs';
import {buildConfig} from '../../05-reconstruction/codex/hosts/dsh/adapter.mjs';
import {prepareBoundBusinessSession} from '../../05-reconstruction/codex/hosts/shared/business-session.mjs';
import {McpStdioClient} from '../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';
import {createSyntheticFixture} from './helpers/business-memory-e2e-fixture.mjs';
import {formWithPreparer,preparerFormColumns} from './helpers/return-read-fixture.mjs';
import {noteUnitCases,rowUnitCases,mergedUnitCases} from './helpers/return-unit-ownership-fixture.mjs';

test('独立 stdio 按版本、角色和页复核；大量相同问题仍只交一次摘要',async()=>{
  const stage=mkdtempSync(join(tmpdir(),'period-delivery-mcp-'));
  const f=createSyntheticFixture(stage,{includeNegativeHistory:false}), workspace=join(stage,'review-host');
  const ctx=createContext({nodePath:process.execPath,apiBase:'http://127.0.0.1:1',databasePath:f.dbPath,sourceRoot:f.sourceA,outputDir:workspace});
  writeBundle(ctx,buildConfig(ctx));
  await prepareBoundBusinessSession(workspace,{accountSetId:f.a,period:'2026-09'});
  const out=join(workspace,'outputs');
  writeFileSync(join(out,'税费.csv'),'税种,申报应纳,账载期末\n'+'增值税,10,19\n'.repeat(180));
  const maker=new McpStdioClient(ctx.serverPath,{cwd:workspace,env:ctx.mcpEnv}).start();
  let client;
  try{
    await maker.initialize();
    client=new McpStdioClient(ctx.serverPath,{cwd:workspace,env:{...ctx.mcpEnv,FINANCE_DIRECT_ROLE:'delivery_reviewer'}}).start();
    await client.initialize();
    const list=(await client.rpc('tools/list',{})).result.tools;
    assert.equal(list.length,3);
    assert(!list.some(t=>t.name==='voucher_correct'));
    assert((await client.call('voucher_correct',{})).isError);
    const empty=await client.call('finance_period_review',{delivery:{}});
    assert.equal(empty.data.error,'finance_delivery_submission_required');
    const submit=async delivery=>{
      const caller=Object.keys(delivery).length?client:maker;
      const r=await caller.call('finance_period_review',{delivery});
      assert(!r.isError,JSON.stringify(r.data));return r.data;
    };
    const a=await submit({});
    assert.equal(a.status,'blocked');
    assert(!existsSync(join(workspace,'reviewed',a.version)));
    assert(Buffer.byteLength(JSON.stringify(a))<2400);
    const issue='vat_field_binding_mismatch';
    const first=await submit({version:a.version,issue});
    assert.equal(first.count,180);
    assert.equal(first.evidence.length,3);
    assert.equal(first.nextOffset,3);
    const frozen=await submit({version:a.version,evidence:true});
    assert.equal(frozen.evidenceDirectory,'review-evidence/'+a.version);
    assert(existsSync(join(workspace,frozen.evidenceDirectory,'outputs','税费.csv')));
    const originals=receipt=>JSON.parse(readFileSync(join(workspace,receipt.evidenceDirectory,'manifest.json'),'utf8')).sources;
    assert.deepEqual(originals(frozen),[]);
    assert.equal((await submit({version:a.version,issue:'delivery_original_scope_unverified'})).role,'accountant');
    assert(!existsSync(join(workspace,'reviewed',a.version)));
    assert((await client.call('finance_period_review',{delivery:{version:a.version,issue,role:'product'}})).isError);
    assert((await client.call('finance_period_review',{delivery:{version:'0'.repeat(32)}})).isError);
    const same=await submit({});
    assert.equal(same.version,a.version);assert.equal(same.changed,0);
    writeFileSync(join(out,'版本说明.txt'),'修订一');
    const b=await submit({});
    writeFileSync(join(out,'版本说明.txt'),'修订二');
    const c=await submit({});
    assert.notEqual(a.version,b.version);assert.notEqual(b.version,c.version);
    assert((await submit({version:c.version,issue})).decision);
    assert.equal((await submit({version:a.version,issue})).currentVersion,false);
    const oldPage=await submit({reviewVersion:a.version,issue,offset:3});
    assert.equal(oldPage.version,a.version);
    assert.equal(oldPage.currentVersion,false);
    assert.equal(oldPage.nextOffset,6);
    assert.equal(oldPage.evidence.length,3);
    assert.match(oldPage.evidence[0].location,/增值税第5行/);
    assert(!existsSync(join(workspace,'reviewed',a.version)));
    const partition=join(f.sourceA,'SYNTHETIC-E2E-LEASE-A');
    mkdirSync(partition);
    copyFileSync(f.originalA,join(partition,'甲原件.json'));
    const scoped=await submit({});
    const own=await submit({version:scoped.version,evidence:true});
    assert.deepEqual(originals(own).map(s=>s.path),['sources/甲原件.json']);
    assert.deepEqual(originals(await submit({version:a.version,evidence:true})),[]);
    const denied=await maker.call('finance_period_review',{delivery:{reviewVersion:scoped.version}});
    assert.equal(denied.data.error,'finance_delivery_reviewer_required');
    const stale=await client.call('finance_period_review',{delivery:{reviewVersion:a.version}});
    assert.equal(stale.data.error,'finance_delivery_submission_changed');
    assert.equal((await submit({reviewVersion:scoped.version})).status,'blocked');
    writeFileSync(join(out,'版本说明.txt'),'送审后另有改动');
    const drift=await client.call('finance_period_review',{delivery:{reviewVersion:scoped.version}});
    assert.equal(drift.data.error,'finance_delivery_submission_changed');
    assert(!existsSync(join(workspace,'reviewed',scoped.version)));
  }finally{await Promise.all([client?.close(),maker.close()]);}
});

test('正常 Direct 制单人提交 15B、复核人按同版签出；原表错栏修正后只投影关闭数量',async t=>{
  const stage=mkdtempSync(join(tmpdir(),'period-delivery-release-'));
  const data=join(stage,'data'),dbPath=join(data,'workbench.db');
  const sources=join(stage,'sources'),workspace=join(stage,'host');
  for(const dir of [data,sources])mkdirSync(dir);
  const env={WORKBENCH_DATA_DIR:data,FINANCE_DATABASE_PATH:dbPath,FINANCE_SOURCE_ROOT:sources,FINANCE_AUDIT_DIR:join(stage,'audit')};
  const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(()=>{for(const [k,v] of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;});
  const A=await import('../server/accounting.mjs');
  const {db}=await import('../server/db.mjs');
  t.after(()=>db.close());
  const {buildReportExport}=await import('../server/report-export.mjs');
  const {buildOfficeExport}=await import('../server/report-office-export.mjs');
  const period='2026-09', name='合成送审企业',enterpriseKey='SYNTHETIC-RELEASE-15B';
  const set=A.createAccountSet({name,profileId:'small-2011-basic-v1',start_period:period,enterprise:{enterpriseKey}});
  A.addAccount(set.id,{code:'222101',name:'应交增值税',direction:'credit',category:'负债'});
  A.setOpeningBalances(set.id,[{code:'1405',debit:100},{code:'222101',credit:3},{code:'3001',credit:97}]);
  A.createVoucher(set.id,syntheticVoucherEvidence({period,voucher_date:'2026-09-05',number:1,status:'posted',
    summary:'合成服务收入',entries:[{code:'1122',debit:105},{code:'5001',credit:100},{code:'222101',credit:5}]},sources));
  const ctx=createContext({nodePath:process.execPath,apiBase:'http://127.0.0.1:1',databasePath:dbPath,sourceRoot:sources,outputDir:workspace});
  writeBundle(ctx,buildConfig(ctx));
  await prepareBoundBusinessSession(workspace,{accountSetId:set.id,period});
  const out=join(workspace,'outputs');
  const reportName='15B_资产负债表.xlsx';
  async function writeBookReports() {
    const native=await buildOfficeExport(set.id,{kind:'balance-sheet',period,format:'xlsx'});
    writeFileSync(join(out,reportName),native.body);
    const trial=buildReportExport(set.id,{kind:'trial-balance',period});
    writeFileSync(join(out,trial.filename),trial.body);
    return trial.filename;
  }
  const trialName=await writeBookReports();
  const stock=new ExcelJS.Workbook();
  stock.addWorksheet('库存').addRows([
    ['商品编码','品名','规格','单位','期初数量','期初金额','购入数量','购入金额','销售数量','销售成本金额','期末数量','期末金额'],
    ['S-1','合成配件','甲型','件',10,100,0,0,0,0,10,100]]);
  writeFileSync(join(out,'进销存.xlsx'),Buffer.from(await stock.xlsx.writeBuffer()));
  writeFileSync(join(sources,'2026-09期初库存.csv'),'商品编码,品名,规格,单位,期初数量,期初金额\nS-1,合成配件,甲型,件,10,100');
  const original=join(sources,'增值税申报原表.csv');
  const fields=[[24,'本期应纳',5],[25,'期初未缴',3],[26,'出口退税',0],[27,'本期已缴',0],[32,'期末未缴',8]];
  const sourceBody=['纳税人名称,所属期,栏次,项目,一般项目本月数（元）',...fields.map(row=>[name,period,...row].join(','))].join('\n');
  writeFileSync(original,sourceBody.replace('本月数（元）','本月数'));
  const taxName='账税核对.csv';
  function writeTaxWorkpaper(rows) {
    writeFileSync(join(out,taxName),['税种,核对项目,申报栏次,申报金额,账载项目,账载金额',
      ...rows.filter(([line])=>line!==26).map(([line,label,value])=>['增值税',label,line,value,label,value].join(','))].join('\n'));
  }
  writeTaxWorkpaper(fields);

  async function review(client,delivery){
    const reply=await client.call('finance_period_review',{delivery});
    assert(!reply.isError,JSON.stringify(reply.data));
    return reply.data;
  }
  const maker=new McpStdioClient(ctx.serverPath,{cwd:workspace,env:ctx.mcpEnv}).start();
  let verifier;
  try{
    await maker.initialize();
    verifier=new McpStdioClient(ctx.serverPath,{cwd:workspace,env:{...ctx.mcpEnv,FINANCE_DIRECT_ROLE:'delivery_reviewer'}}).start();
    await verifier.initialize();
    const noUnit=await review(maker,{});
    assert.equal(noUnit.status,'blocked');
    assert.equal((await review(verifier,{reviewVersion:noUnit.version})).status,'blocked');
    const lacking=await review(verifier,{version:noUnit.version,issue:'vat_form_amount_unit_missing'});
    assert(lacking.evidence.some(row=>row.location.includes('第5列')));
    assert(!existsSync(join(workspace,'reviewed',noUnit.version)));

    writeFileSync(original,sourceBody.replace('24,本期应纳','24,期末未缴'));
    const bad=await review(maker,{});
    assert.equal(bad.status,'blocked');
    const rejected=await review(verifier,{reviewVersion:bad.version});
    assert.equal(rejected.status,'blocked');
    assert.equal(rejected.version,bad.version);
    const detail=await review(verifier,{reviewVersion:bad.version,issue:'vat_form_field_unverified'});
    assert.equal(detail.role,'accountant');
    assert.match(detail.evidence[0].location,/增值税申报原表\.csv.*24栏/);
    assert(!existsSync(join(workspace,'reviewed',bad.version)));

    writeFileSync(original,sourceBody);
    const fixed=await review(maker,{since:bad.version});
    assert.notEqual(fixed.version,bad.version);
    assert.equal(fixed.status,'awaiting_independent_review',JSON.stringify(fixed));
    assert.deepEqual(fixed.handoff,{role:'delivery_reviewer',delivery:{reviewVersion:fixed.version}});
    assert.equal(fixed.outstanding,0);
    assert.equal(fixed.resolved,bad.outstanding);
    assert(!existsSync(join(workspace,'reviewed',fixed.version)));
    const signed=await review(verifier,fixed.handoff.delivery);
    assert.equal(signed.status,'ready_for_accountant');
    assert.equal(signed.version,fixed.version);
    assert.equal(signed.package,'reviewed/'+fixed.version);
    assert.equal(signed.resolved,bad.outstanding);
    for(const receipt of [fixed,signed]){
      assert.equal(receipt.outstanding,0);
      for(const key of ['queue','resolvedIssues','more','evidence'])assert(!Object.hasOwn(receipt,key));
      assert(!JSON.stringify(receipt).includes('vat_form_field_unverified'));
    }
    const published=join(workspace,signed.package);
    const manifest=JSON.parse(readFileSync(join(published,'manifest.json'),'utf8'));
    assert.equal(manifest.version,fixed.version);
    assert.deepEqual(manifest.outputs.map(f=>f.path).sort(),[reportName,trialName,'进销存.xlsx',taxName].map(n=>'outputs/'+n).sort());
    assert.equal(readFileSync(join(published,manifest.ledger.path)).subarray(0,15).toString(),'SQLite format 3');
    for(const output of manifest.outputs){
      const artifact=readFileSync(join(published,output.path));
      assert.equal(createHash('sha256').update(artifact).digest('hex'),output.sha256);
      assert.deepEqual(artifact,readFileSync(join(workspace,output.path)));
    }

    // 同一业务入口接收原件旁的位置计划。制单、独立复核和历史取证均以捕获的实际字节为准。
    const sidecar=original+'.read-plan.json';
    const mapped=['报表项目说明,申报序号,一般项目本年累计,所属月份,报表填写单位,一般项目本月数（元）',
      ...fields.map(([line,label,amount])=>[label,line,300+line,period,name,amount].join(','))].join('\n');
    const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
    const planFor=body=>({kind:'vat',sourceSha256:hash(body),table:1,headerRow:1,
      columns:{item:1,line:2,generalYtd:3,period:4,taxpayerName:5,generalCurrent:6}});
    writeFileSync(original,mapped);
    writeFileSync(sidecar,JSON.stringify(planFor(mapped)));
    const planned=await review(maker,{since:signed.version});
    assert.equal(planned.status,'awaiting_independent_review');
    assert.notEqual(planned.version,signed.version);
    const changed=mapped.replace('本期应纳,24,324,'+period+','+name+',5','本期应纳,24,324,'+period+','+name+',6')
      .replace('期末未缴,32,332,'+period+','+name+',8','期末未缴,32,332,'+period+','+name+',9');
    writeFileSync(original,changed);
    const drift=await verifier.call('finance_period_review',{delivery:{reviewVersion:planned.version}});
    assert.equal(drift.data.error,'finance_delivery_submission_changed');
    const stale=await review(maker,{since:planned.version});
    assert.equal(stale.status,'blocked');
    const staleDetail=await review(verifier,{version:stale.version,issue:'source_read_plan_source_changed'});
    assert.equal(staleDetail.count,1);
    writeFileSync(sidecar,JSON.stringify(planFor(changed)));
    const mismatched=await review(maker,{since:stale.version});
    const gaps=await review(verifier,{version:mismatched.version,issue:'vat_ledger_reconciliation'});
    assert.deepEqual(gaps.evidence.map(r=>[r.location,r.actual,r.expected,r.differenceMinor]),
      [['本期应纳 / 第24栏','500','600','-100'],['期末未缴 / 第32栏','800','900','-100']]);

    writeFileSync(original,mapped);
    writeFileSync(sidecar,JSON.stringify(planFor(mapped),null,2));
    const restored=await review(maker,{since:mismatched.version});
    assert.notEqual(restored.version,planned.version);
    assert.equal(restored.status,'awaiting_independent_review');
    const signedPlan=await review(verifier,restored.handoff.delivery);
    assert.equal(signedPlan.status,'ready_for_accountant');
    const evidence=await review(verifier,{version:signedPlan.version,evidence:true});
    const directory=join(workspace,evidence.evidenceDirectory);
    const snapshot=JSON.parse(readFileSync(join(directory,'manifest.json'),'utf8'));
    for (const suffix of ['','.read-plan.json']) {
      const path='sources/增值税申报原表.csv'+suffix;
      const bytes=readFileSync(original+suffix);
      assert.equal(snapshot.sources.find(f=>f.path===path).sha256,hash(bytes));
      assert.deepEqual(readFileSync(join(directory,path)),bytes);
    }

    // E1 标明即退本月的单位，C7 越过填表人右侧的空格，独立说明一般本月的单位。
    A.createVoucher(set.id,syntheticVoucherEvidence({period,voucher_date:'2026-09-10',number:2,status:'posted',
      summary:'合成第二笔服务收入',entries:[{code:'1122',debit:113.64},{code:'5001',credit:100},{code:'222101',credit:13.64}]},sources));
    await writeBookReports();
    const amounts=['18.64','3.00','0.00','0.00','21.64'];
    writeTaxWorkpaper(fields.map(([line,label],i)=>[line,label,amounts[i]]));
    const general={table:1,area:'body',row:7,column:3,appliesTo:'generalCurrent'};
    const refund={table:1,area:'body',row:1,column:5,appliesTo:'refundCurrent'};
    async function submitAndReview(unit,moneyUnits) {
      const body=formWithPreparer({enterprise:name,month:period,amounts,unit});
      writeFileSync(original,body);
      writeFileSync(sidecar,JSON.stringify({kind:'vat',sourceSha256:hash(body),table:1,headerRow:1,columns:preparerFormColumns,moneyUnits}));
      const made=await review(maker,{});
      const checked=await review(verifier,{reviewVersion:made.version});
      assert.equal(checked.version,made.version);
      return {made,checked};
    }
    for (const [references,missingColumn,knownGap] of [
      [[refund],4,false],[[general],5,true],[[general,refund],null,true],
    ]) {
      const {made,checked}=await submitAndReview('万元',references);
      assert.equal(made.status,'blocked',JSON.stringify(made));
      assert.equal(checked.status,'blocked',JSON.stringify(checked));
      assert(!existsSync(join(workspace,'reviewed',made.version)));
      if (missingColumn) {
        const detail=await review(verifier,{version:made.version,issue:'vat_form_amount_unit_missing'});
        assert.equal(detail.role,'accountant');
        const repair=detail.evidence.find(row=>row.location.includes('第'+missingColumn+'列'));
        assert.match(repair?.note ?? '',missingColumn===4?/一般项目本月数/:/即征即退项目本月数/,JSON.stringify(detail));
      }
      if (knownGap) {
        const detail=await review(verifier,{version:made.version,issue:'vat_ledger_reconciliation'});
        const current=detail.evidence.find(row=>row.location==='本期应纳 / 第24栏');
        assert.deepEqual([current?.actual,current?.expected,current?.differenceMinor],['1864','18640000','-18638136']);
      }
    }
    const {made,checked}=await submitAndReview('元',[general,refund]);
    assert.equal(made.status,'awaiting_independent_review',JSON.stringify(made));
    assert.equal(checked.status,'ready_for_accountant',JSON.stringify(checked));
    assert.equal(checked.outstanding,0);
    const archived=join(workspace,checked.package);
    const signedBookPath=join(archived,'books.sqlite');
    const archivedHash=hash(readFileSync(signedBookPath));
    const signedBooks=new DatabaseSync(signedBookPath,{readOnly:true});
    try {
      const posted=signedBooks.prepare("SELECT e.credit FROM vouchers v JOIN voucher_entries e ON v.id=e.voucher_id "+
        "WHERE v.account_set_id=? AND v.period=? AND v.status='posted' AND e.code='222101' ORDER BY v.number").all(set.id,period);
      assert.deepEqual(posted.map(row=>row.credit),[5,13.64]);
      assert.equal(existsSync(signedBookPath+'-wal'),false);
      assert.equal(existsSync(signedBookPath+'-shm'),false);
      const verified=await review(verifier,{version:checked.version});
      assert.equal(verified.package,checked.package);
    } finally {signedBooks.close();}
    assert.equal(hash(readFileSync(signedBookPath)),archivedHash);
    assert.equal(existsSync(signedBookPath+'-wal'),false);
    assert.equal(existsSync(signedBookPath+'-shm'),false);
    const proof=await review(verifier,{version:checked.version,evidence:true});
    for (const suffix of ['','.read-plan.json'])
      assert.deepEqual(readFileSync(join(workspace,proof.evidenceDirectory,'sources','增值税申报原表.csv'+suffix)),readFileSync(original+suffix));

    // 逐版核对两个进程的回执、历史库的原件与账库对象，以及复核人实际签出的归档。
    assert.notEqual(maker.child.pid,verifier.child.pid);
    const historyRoot=join(data,'.finance-delivery'),names=readdirSync(historyRoot);
    assert.equal(names.length,1);
    const history=new DatabaseSync(join(historyRoot,names[0],'history.sqlite'),{readOnly:true});
    try {
      const readVersion=history.prepare('SELECT report,manifest,checksum FROM versions WHERE version=?');
      const readObject=history.prepare('SELECT bytes FROM objects WHERE sha=?');
      const input={enterprise:name,month:period,amounts,taxpayerId:'SYNTHETICVAT9001'};
      const samples=[...noteUnitCases(input),...rowUnitCases(input),...mergedUnitCases(input)];
      let active=original;
      for (const sample of samples) {
        const filename='增值税申报原表'+sample.extension, destination=join(sources,filename);
        if (destination!==active) {
          renameSync(active,destination);
          renameSync(active+'.read-plan.json',destination+'.read-plan.json');
          active=destination;
        }
        const mapping=Buffer.from(JSON.stringify({kind:'vat',sourceSha256:hash(sample.bytes),table:1,headerRow:sample.headerRow,
          columns:sample.columns,moneyUnits:sample.moneyUnits}));
        writeFileSync(active,sample.bytes);
        writeFileSync(active+'.read-plan.json',mapping);
        const submitted=await review(maker,{});
        const result=await review(verifier,{reviewVersion:submitted.version});
        assert.equal(result.version,submitted.version,sample.label);
        const row=readVersion.get(result.version);
        assert.equal(hash(row.report),row.checksum,sample.label);
        const report=JSON.parse(row.report),captured=JSON.parse(row.manifest);
        assert.equal(report.version,result.version,sample.label);
        assert.deepEqual([captured.scope.accountSetId,captured.scope.period],[set.id,period],sample.label);
        for (const [file,bytes] of [[filename,sample.bytes],[filename+'.read-plan.json',mapping]]) {
          const reference=captured.sources.find(f=>f.name===file);
          assert.equal(reference?.sha256,hash(bytes),sample.label+' '+file);
          assert.deepEqual(Buffer.from(readObject.get(reference.sha256).bytes),bytes,sample.label+' '+file);
        }
        const bookBytes=Buffer.from(readObject.get(captured.book).bytes);
        assert.equal(hash(bookBytes),captured.book,sample.label);
        const copy=join(stage,'账库读回-'+result.version+'.sqlite');
        writeFileSync(copy,bookBytes);
        const books=[copy];
        const release=join(workspace,'reviewed',result.version);
        if (sample.issue) {
          assert.deepEqual([submitted.status,result.status],['blocked','blocked'],sample.label+' '+JSON.stringify(result));
          assert.equal(report.reviewedBy,undefined,sample.label);
          assert.equal(report.package,undefined,sample.label);
          assert(!existsSync(release),sample.label);
          const detail=await review(verifier,{version:result.version,issue:sample.issue});
          assert.equal(detail.role,'accountant',sample.label);
          assert(detail.evidence.some(e=>e.location.includes(filename) && /第\d+行第\d+列/u.test(e.location)),sample.label+' '+JSON.stringify(detail));
        } else {
          assert.deepEqual([submitted.status,result.status,result.outstanding],['awaiting_independent_review','ready_for_accountant',0],sample.label);
          assert.equal(report.reviewedBy,'delivery_reviewer',sample.label);
          assert.equal(report.package,'reviewed/'+result.version,sample.label);
          assert.equal(result.package,report.package,sample.label);
          const manifest=JSON.parse(readFileSync(join(release,'manifest.json'),'utf8'));
          const archived=join(release,manifest.ledger.path);
          assert.deepEqual([manifest.version,manifest.ledger.sha256],[result.version,hash(readFileSync(archived))],sample.label);
          books.push(archived);
        }
        for (const path of books) {
          const book=new DatabaseSync(path,{readOnly:true});
          try {
            const opening=book.prepare("SELECT credit FROM opening_balances WHERE account_set_id=? AND code='222101'").get(set.id);
            const postings=book.prepare("SELECT v.number,e.debit,e.credit FROM vouchers v JOIN voucher_entries e ON v.id=e.voucher_id "+
              "WHERE v.account_set_id=? AND v.period=? AND v.status='posted' AND e.code='222101' ORDER BY v.number").all(set.id,period);
            assert.equal(opening.credit,3,sample.label);
            assert.deepEqual(postings.map(v=>[v.number,v.debit,v.credit]),[[1,0,5],[2,0,13.64]],sample.label);
          } finally {book.close();}
        }
      }
    } finally {history.close();}
  }finally{await Promise.all([verifier?.close(),maker.close()]);}
});
