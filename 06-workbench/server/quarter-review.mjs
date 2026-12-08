import {committedPostingEvidence} from './posting-evidence-index.mjs';
// 中文季度复核包：真实账库快照与调用前的字段映射并列，技术轨迹留在后台。
import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync,lstatSync,realpathSync,readdirSync} from 'node:fs';
import {dirname,join,resolve,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {resolveDirectFinanceTarget} from './direct-finance-target.mjs';
import {financeAuditDirectory,listFinanceCalls,readFinanceCall,annotateFinanceCall} from './finance-call-chain.mjs';
import {DatabaseSync} from 'node:sqlite';
import {buildQuarterCashFlow,firstAvailableQuarterMonth,isQuarterCashAccount,SMALL_CASH_FLOW_ITEMS} from './quarter-cash-flow.mjs';
import {finalizeTraceVersion,traceFlowRecorder,withReportTraceTransaction,yuan} from './report-trace-storage.mjs';
import {quarterTraceSheets,weightsOf} from './report-trace-plans.mjs';
import {traceSource,trustedSourceRootForTrace} from './report-trace-basis.mjs';
import {assertRestoreOpenPath,assertRestoreWritable} from './local-restore-control.mjs';
import {storedCents,centsToNumber} from './money.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const m=centsToNumber,c=storedCents;
const sum=(rows,key)=>m(rows.reduce((n,r)=>n+c(r[key]??0),0n));
const difference=(a,b)=>m(c(a)-c(b));
const esc=v=>String(v??'未提供').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
const enumLabels={general:'一般纳税人',small:'小规模纳税人',eligible:'符合所选优惠条件',ineligible:'不符合所选优惠条件',unknown:'未知',city:'市区',county_town:'县城或镇',other:'其他地区',monthly:'按月',quarterly:'按季',month:'月',quarter:'季度',debit:'借方',credit:'贷方',deductible:'选择可抵扣',non_deductible:'选择不抵扣',ordinary:'普通',special:'专用',unissued:'未开票'};
const display=v=>v===null||v===undefined?'未知':typeof v==='boolean'?(v?'是':'否'):typeof v==='object'?JSON.stringify(v):enumLabels[v]??String(v);
const safeUrl=u=>{try{const url=new URL(u);return url.protocol==='https:'&&!url.username&&!url.password?url.href:null;}catch{return null;}};
const transformLabels={identity:'直接取值',sum:'原值相加',difference:'首项减后续各项',product:'原值相乘',selection:'依据业务事实选择'};
function directory(path){if(typeof path!=='string'||!isAbsolute(path))fail('finance_quarter_output_required','需要配置季度报告保存目录。');const full=resolve(path);for(let p=full;;p=dirname(p)){try{if(lstatSync(p).isSymbolicLink())fail('finance_quarter_output_invalid','报告目录不允许链接跳转。');}catch(e){if(e.code!=='ENOENT')throw e;}if(dirname(p)===p)break;}mkdirSync(full,{recursive:true});if(realpathSync(full).toLowerCase()!==full.toLowerCase())fail('finance_quarter_output_invalid','报告目录位置不一致。');return full;}
function sameEntries(input,actual){if(!Array.isArray(input)||input.length!==actual.length)return false;return input.every((e,i)=>String(e.code)===String(actual[i].code)&&c(e.debit??0)===c(actual[i].debit)&&c(e.credit??0)===c(actual[i].credit));}
const voucherLabel=entry=>entry?`${entry.period} ${entry.word||'记'}-${String(entry.number).padStart(3,'0')}`:'未绑定实际凭证';
const businessTools=new Set(['finance_workpaper','finance_tax_calculate','finance_annual_workpaper','finance_tax_summary_calculate']);
const incompleteStates=new Set(['partial','incomplete','needs_material','needs_inputs','unsupported','failed','unknown','rejected']);
const issueTitles={agency_opening_inventory_unverified:'工具的期初存货核验分支尚未完成',agency_inventory_shortage:'原生核算可用存货层不足，相关出库未完成',agency_return_original_missing:'原生退货计算未匹配原销售记录',income_expense_nature_missing:'工具尚未完整确认收入或支出的业务性质'};
const taxTitles={vat:'增值税',vat_prepayment:'增值税预缴',urban_maintenance:'城市维护建设税',education_surcharge:'教育费附加',local_education:'地方教育附加',corporate_income:'企业所得税',salary_withholding:'工资薪金个人所得税',other_withholding:'其他代扣税费',social_insurance:'社会保险费',housing_fund:'住房公积金',stamp:'印花税',property:'房产税',urban_land:'城镇土地使用税',vehicle_vessel:'车船税',vehicle_purchase:'车辆购置税',disability_fund:'残疾人就业保障金',cultural_construction:'文化事业建设费',union_funds:'工会经费',land_appreciation:'土地增值税',consumption:'消费税',resource:'资源税',water_resource:'水资源税',environment:'环境保护税',deed:'契税',farmland_occupation:'耕地占用税',customs:'关税',tobacco:'烟叶税',vessel_tonnage:'船舶吨税'};
function businessProblems(record,period){
 if(!businessTools.has(record.tool))return [];
 const result=record.output??{},states=[result.status,result.projection?.status,result.accounting?.status,result.review?.status],issues=[result.review?.issues,result.projection?.review?.issues,result.accounting?.issues].find(v=>Array.isArray(v)&&v.length)??[],counts=new Map();
 for(const issue of issues){if(typeof issue?.code!=='string')continue;counts.set(issue.code,(counts.get(issue.code)??0)+1);}
 if(!counts.size&&(states.some(state=>incompleteStates.has(state))||record.status==='failed'))counts.set('business_result_incomplete',1);
 const critical=new Set(['agency_opening_inventory_unverified','agency_inventory_shortage','agency_return_original_missing','income_expense_nature_missing']);
 return [...counts].map(([code,count])=>{const tax=/^(.*)_(missing|unknown)$/.exec(code),title=issueTitles[code]??(taxTitles[tax?.[1]]?`${taxTitles[tax[1]]}工具处理未完成，原因待核`:'底稿仍有未完成事项，需核查原计算记录');
  return {callId:record.callId,tool:record.tool,period,startedAt:record.begin.startedAt,businessReference:`${period} 核算底稿（${record.begin.startedAt.replace('T',' ').replace('Z',' 协调世界时')}）`,code,count,title,status:'工具未完整处理，解决情况待核',interpretation:'这是工具处理状态，不等于企业未认证、无扣除资格或原件一定缺失；需区分原件事实、字段表达限制与真实缺件。',impact:critical.has(code)?'库存、营业成本、利润及相关计税基础尚不能确认；不得用账表平衡证明完整。':taxTitles[tax?.[1]]?'相关税费的适用性、计税基础或应纳金额尚不能确认。':'相关业务处理及账表完整性尚不能确认；须核对原计算中的具体未完成条件。',impactAmount:null,sourceState:record.sourceCurrentness==='unchanged'?'调用与来源版本一致':'保留历史问题；来源版本已变化或尚未核验',resultState:states.some(state=>incompleteStates.has(state))?'业务结果未完成':'计算记录含未解决事项'};
 });
}
function voucherCoverage(entries,evidence){
 const fields=entries.flatMap((entry,index)=>['code',...(c(entry.debit)!==0n?['debit']:[]),...(c(entry.credit)!==0n?['credit']:[])].map(key=>{
  const pointer=`/entries/${index}/${key}`,matches=evidence.mappings.filter(m=>m.inputPointer===pointer&&m.sources?.length),amountContext=evidence.mappings.some(m=>[`/entries/${index}/debit`,`/entries/${index}/credit`].includes(m.inputPointer)&&m.sources?.length&&m.valueMatched===true&&m.transform!=='selection'),covered=key==='code'?Boolean(amountContext&&evidence.method)||matches.some(m=>m.valueMatched===true||m.transform==='selection'&&m.reason):matches.some(m=>m.valueMatched===true&&m.transform!=='selection');
  return {line:index+1,pointer,label:key==='code'?'实际科目及选择方法':key==='debit'?'借方金额':'贷方金额',value:entry[key],covered:Boolean(covered),reason:covered?(key==='code'?'实际凭证科目随金额来源展示，选择方法仍待人审':'已记录金额来源，业务含义仍待复核'):key==='code'?'本条科目已展示，但缺少相应业务金额依据':'缺少金额原值转换或可信计算来源；原生计算到凭证的映射待核，说明性选择不能代替金额依据'};
 }));return {fields,complete:fields.length>0&&fields.every(f=>f.covered)};
}
function materialReads(auditDir){
 const root=join(auditDir,'原件读取'),records=[];try{if(lstatSync(root).isSymbolicLink())return records;}catch{return records;}
 for(const name of readdirSync(root).slice(0,10000)){try{const dir=join(root,name),file=join(dir,'阅读记录.json');if(!lstatSync(dir).isDirectory()||lstatSync(dir).isSymbolicLink())continue;const stat=lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>2*1024*1024)continue;const record=JSON.parse(readFileSync(file,'utf8'));if(record.stage!=='material_read'||record.status!=='returned'||typeof record.snapshotPath!=='string')continue;
  const snapshot=resolve(record.snapshotPath);if(dirname(snapshot)!==resolve(dir))continue;const ss=lstatSync(snapshot);if(!ss.isFile()||ss.isSymbolicLink()||ss.nlink!==1||ss.size>8*1024*1024)continue;if(sha(readFileSync(snapshot))!==record.sha256)continue;records.push(record);
 }catch{continue;}}
 return records;
}
async function evidenceFor(snapshot,auditDir,dbPath){
 const index=await listFinanceCalls({auditDir,limit:10000}),groups=[],businessIssues=[],reads=materialReads(auditDir);
 for(const row of index.calls){if(row.integrity!=='verified')continue;const record=await readFinanceCall({auditDir,callId:row.callId}),args=record.input;
  const declaredId=args.accountSetId??args.target?.accountSetId??args.scope?.accountSetId;if(declaredId!==undefined&&Number(declaredId)!==snapshot.scope.accountSetId)continue;
  const observed=record.end?.scope;
  const declaredPeriod=args.period??args.target?.period??args.scope?.period;
  if(record.end?.scopeState!=='observed'||['accountSetId','databaseInstanceId','enterpriseKey','currency'].some(k=>observed?.[k]!==snapshot.scope[k])||!snapshot.periods.includes(observed?.period)||declaredPeriod!==undefined&&observed.period!==declaredPeriod)continue;
  const configured=record.end?.metadata?.configuredTarget?.databasePath??record.begin.configuredTarget?.databasePath;if(typeof configured!=='string'||resolve(configured).toLowerCase()!==resolve(dbPath).toLowerCase())continue;
  const problems=businessProblems(record,observed.period);businessIssues.push(...problems);
  const descriptor=record.end?.metadata?.businessEvidence;if(!descriptor)continue;
  if(descriptor.file!=='business-evidence.json')continue;const file=join(record.recordPath,descriptor.file),st=lstatSync(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>16*1024*1024)continue;
  const bytes=readFileSync(file);if(bytes.length!==descriptor.bytes||sha(bytes)!==descriptor.sha256)continue;const evidence=JSON.parse(bytes);
  for(const source of [...evidence.mappings,...evidence.cashFlowAllocations].flatMap(m=>m.sources))source.materialReads=reads.filter(r=>r.sha256===source.sha256&&resolve(r.originalPath).toLowerCase()===resolve(source.path).toLowerCase()&&r.finishedAt<=record.begin.startedAt).map(r=>({capturedAt:r.capturedAt,selection:r.selection,structure:r.structure,agentTelemetry:r.agentTelemetry}));
  const voucherId=record.output?.projection?.voucherId??record.output?.id??null,actual=snapshot.entries.filter(e=>e.voucher_id===voucherId);
  const inputEntries=record.tool==='voucher_create'?args.entries:null;
  const accepted=record.status==='returned'&&record.output?.ok!==false&&record.sourceCurrentness==='unchanged'&&evidence.captureStage==='before_business_execution'&&evidence.valueMismatches===0;
  const voucherBound=record.tool==='voucher_create'&&Number.isSafeInteger(voucherId)&&actual.length>0&&actual[0].period===args.period&&sameEntries(inputEntries,actual);
  groups.push({callId:record.callId,tool:record.tool,startedAt:record.begin.startedAt,accepted,businessStatus:problems.length?'底稿未完成，见已知缺件及影响':null,executionState:accepted?'已返回，来源版本一致':'执行或来源需要核查',voucherId:voucherBound?voucherId:null,businessReference:voucherBound?voucherLabel(actual[0]):`${observed.period} 未入账计算`,voucherCoverage:voucherBound?voucherCoverage(actual,evidence):null,voucherBinding:voucherBound?'凭证编号、期间和分录金额与实际账库一致；来源覆盖另逐字段检查':'尚无与当前账库一致的凭证绑定',evidence,engineRules:record.output?.rules??null,result:record.output});
 }
 // post/HTTP/领域入口同样由原生守卫采集；不要求模型事后重填执行日志。
 for(const record of committedPostingEvidence(dbPath,snapshot.scope)){
  const actual=snapshot.entries.filter(e=>e.voucher_id===record.voucherId);
  if(!actual.length||!snapshot.periods.includes(actual[0].period)||actual[0].period!==record.content.period||actual[0].voucher_date!==record.content.voucher_date||!sameEntries(record.content.entries,actual))continue;
  // 同一字段证据在MCP外层和领域层都采集时只展示一次；后续不同版本仍单独保留。
  const evidenceKey=e=>JSON.stringify({method:e.method,mappings:e.mappings,rules:e.rules,cashFlowAllocations:e.cashFlowAllocations},(key,value)=>['materialReads','capturedAt'].includes(key)?undefined:value);
  if(groups.some(g=>g.voucherId===record.voucherId&&evidenceKey(g.evidence)===evidenceKey(record.evidence)))continue;
  groups.push({callId:'posting:'+record.attemptId,tool:'voucher_post',startedAt:record.startedAt,accepted:record.unchanged&&record.evidence.valueMismatches===0,businessStatus:null,executionState:record.unchanged?'原生提交已核对，来源版本一致':'原件版本已改变或待核',voucherId:record.voucherId,businessReference:voucherLabel(actual[0]),voucherCoverage:voucherCoverage(actual,record.evidence),voucherBinding:'原生审计已提交；企业、凭证日期、期间和分录与当前账库一致',evidence:record.evidence,engineRules:null,result:{operationId:record.operationId,attemptId:record.attemptId}});
 }
 return {groups:groups.sort((a,b)=>a.startedAt.localeCompare(b.startedAt)),businessIssues:businessIssues.sort((a,b)=>a.startedAt.localeCompare(b.startedAt)),omitted:index.omitted};
}
const balanceFields=['opening_debit','opening_credit','period_debit','period_credit','closing_debit','closing_credit'];
function makeSheets(snapshot,groups,cashFlow,checks,businessIssues){
 const sheets=[];const add=(name,columns,rows,types,notes=[])=>sheets.push({name,title:name,columns,rows,columnTypes:types,unit:'元',notes});
 const end=snapshot.months.at(-1),last=end.reports?.['balance-sheet']?.data,pl=end.reports?.['income-statement']?.data;
 add('复核总览',['项目','本期结果'],[['企业',snapshot.accountSet.name],['期间',`${snapshot.periods[0]}至${snapshot.periods[2]}`],['会计准则',snapshot.accountSet.accounting_standard],['营业收入（累计）',pl?.ytd?.['营业收入']??null],[businessIssues.length?'净利润（账内暂列，尚不可定稿）':'净利润（账内累计）',pl?.ytd?.['净利润']??null],['资产总额',last?.totals.assets??null],['负债总额',last?.totals.liabilities??null],['所有者权益',last?.totals.equity??null],['现金净增加额',cashFlow.quarter?.rows[19]?.value??null],['需要关注的核对项',checks.filter(r=>r.status!=='通过').length],['已知底稿问题（含历史记录）',businessIssues.reduce((n,r)=>n+r.count,0)],['账表使用状态',businessIssues.length?'账内暂列，尚不可定稿':'待人工复核']],['text','mixed'],['账表来自同一只读账簿快照。原件语义、分类和规则选择仍需按字段映射复核；数字勾稽不代替业务判断。']);
 add('已知缺件及影响',['期间','核算记录','工具已知事项','记录数量','业务结果','处理状态','可能影响','影响金额','证据状态','原件事实与工具状态的边界'],businessIssues.map(r=>[r.period,r.businessReference,r.title,r.count,r.resultState,r.status,r.impact,r.impactAmount,r.sourceState,r.interpretation]),['text','text','text','integer','text','text','text','money','text','text'],['本页独立采集同一账库及主体的可信核算回执，不要求另填字段映射。历史问题不因后来调用返回而自动消失，也不据此断言目前账簿必然漏记。','影响金额未知，不填零、不推算补账金额；资料或规则缺口未核实前，借贷平衡不能证明成本、利润或计税基础完整。']);
 add('规则与参数',['业务凭证或计算标识','业务事项','处理方法','工具参数含义','实际科目','业务说明','实际传入值','转换方式','来源文件或计算结果','来源位置','原件表头或结果字段','来源值','选取理由','数值核对','规则及适用依据'],groups.flatMap(g=>g.evidence.mappings.map(r=>[g.businessReference,g.evidence.businessLabel,g.evidence.method,r.target.label,r.target.accountCode??'',r.parameterLabel,display(r.actualValue),transformLabels[r.transform],r.sources.map(s=>s.fileName).join('；'),r.sources.map(s=>s.location).join('；'),r.sources.map(s=>s.headers.map(h=>h.join(' | ')).join(' / ')).join('；'),r.sources.map(s=>display(s.selectedValue)).join('；'),r.reason??'',r.valueMatched===true?'数值一致，含义待核':r.valueMatched===false?'数值不一致':'业务选择待核',g.evidence.rules.map(x=>`${x.title} ${x.locator??''}；${x.reason}`).join('\n')])),Array(15).fill('text'),['工具参数含义来自固定合同字典；业务说明、处理方法和规则适用理由为调用者选择，不能伪称引擎已审定。']);
 add('原件结构',['业务凭证或计算标识','业务事项','来源类型','原文件','实际位置','表头层级','原表头完整行','数据行标题','对应原始数据行'],groups.flatMap(g=>g.evidence.mappings.flatMap(r=>r.sources.filter(s=>s.kind!=='native_calculation').flatMap(s=>s.headers.map((h,i)=>[g.businessReference,g.evidence.businessLabel,'原始资料',s.fileName,s.location,i+1,h.map(display).join(' | '),s.rows.map(x=>x.rowLabel).join('；'),s.rows.map(x=>x.values.map(display).join(' | ')).join('\n')])))),['text','text','text','text','text','integer','text','text','text'],['本页仅列原始资料；原生计算结果字段在规则与参数页及对应计算来源卡片列示，不称为原件表头。']);
 const balanceRows=[];
 for(const month of snapshot.months){if(month.missing)continue;
  for(const [stage,table]of [['结转前（重建）',month.preClose],['结转后（当前账簿）',month.reports['trial-balance'].data]])balanceRows.push(...table.lines.map(r=>[month.period,stage,r.code,r.name,...balanceFields.map(k=>r[k])]));
 }
 add('科目余额表',['期间','结转状态','科目代码','科目名称','期初借方','期初贷方','本期借方','本期贷方','期末借方','期末贷方'],balanceRows,['text','text','text','text',...Array(6).fill('money')],['结转前为同一快照剔除本月已过账损益结转后的重建口径；未完成结转不会被当作已经结转。']);
 const periods=snapshot.periods,monthly=snapshot.months.filter(x=>!x.missing),first=firstAvailableQuarterMonth(snapshot.months);
 if(monthly.length===3){const tb=monthly.at(-1).reports['trial-balance'].data;
  balanceRows.push(...tb.lines.map((r,i)=>['季度','当前账簿',r.code,r.name,first.reports['trial-balance'].data.lines[i].opening_debit,first.reports['trial-balance'].data.lines[i].opening_credit,sum(monthly.map(x=>x.reports['trial-balance'].data.lines[i]),'period_debit'),sum(monthly.map(x=>x.reports['trial-balance'].data.lines[i]),'period_credit'),r.closing_debit,r.closing_credit]));
 }
 const plRows=monthly.at(-1)?.reports['income-statement'].data.rows.current??[];
 add('利润表',['项目',...periods.map(p=>`${Number(p.slice(5))}月`),'季度累计'],plRows.map(r=>{const values=snapshot.months.map(x=>x.missing?null:(x.reports['income-statement'].data.rows.current.find(a=>a.id===r.id)?.valueMinor??null));return [r.label,...values.map(v=>v===null?null:m(BigInt(v))),values.some(v=>v===null)?null:m(values.reduce((n,v)=>n+BigInt(v),0n))];}),['text',...Array(4).fill('money')]);
 const bs=monthly.at(-1)?.reports['balance-sheet'].data;
 add('资产负债表',['项目','季度期初',...periods.map(p=>`${Number(p.slice(5))}月末`)],(bs?.rows??[]).map(r=>[r.label,first?.reports['balance-sheet'].data.opening.rows.find(x=>x.id===r.id)?.valueMinor===undefined?null:m(BigInt(first.reports['balance-sheet'].data.opening.rows.find(x=>x.id===r.id).valueMinor)),...snapshot.months.map(x=>{const value=x.reports?.['balance-sheet'].data.rows.find(a=>a.id===r.id)?.valueMinor;return value===undefined?null:m(BigInt(value));})]),['text',...Array(4).fill('money')]);
 add('现金流量表',['行次','项目',...periods.map(p=>`${Number(p.slice(5))}月`),'季度累计'],(cashFlow.quarter?.rows??cashFlow.months.find(x=>!x.missing)?.rows??[]).map((r,i)=>[r.line,r.label,...cashFlow.months.map(x=>x.rows?.[i].value??null),cashFlow.quarter?.rows[i].value??null]),['integer','text',...Array(4).fill('money')],[cashFlow.method,cashFlow.scope,'待分类收付金额单独列在现金收付明细；分类未完成时表内对应项目为已分类部分，不能当完整金额。']);
 const cashLabel=t=>voucherLabel(snapshot.entries.find(e=>e.voucher_id===t.voucherId));
 add('现金收付明细',['日期','业务凭证标识','业务摘要','现金流项目','收入','支出','分类依据','状态'],cashFlow.months.flatMap(x=>[...(x.transactions??[]).map(t=>[t.date,cashLabel(t),t.summary,t.item,t.direction==='in'?Number(t.amount):t.incoming??0,t.direction==='out'?Number(t.amount):t.outgoing??0,t.reason??'现金账户内部划转','已记录分类选择']),...(x.unknown??[]).map(t=>[t.date,cashLabel(t),t.summary,'待分类',t.incoming,t.outgoing,t.reason,'需要核对'])]),['text','text','text','text','money','money','text','text']);
 const names=new Map(snapshot.accounts.map(a=>[a.code,a.name]));add('凭证与明细',['期间','日期','业务凭证标识','业务摘要','科目代码','科目名称','借方','贷方','记账状态'],snapshot.entries.map(e=>[e.period,e.voucher_date,voucherLabel(e),e.summary||e.voucher_summary,e.code,names.get(e.code),e.debit,e.credit,{posted:'已过账',draft:'草稿',superseded:'已被替代'}[e.status]??'待核']),['text','text','text','text','text','text','money','money','text']);
 const taxRows=snapshot.months.flatMap(month=>month.missing?[]:month.reports['trial-balance'].data.lines.filter(r=>/^2221/.test(r.code)).map(r=>[month.period,r.code,r.name,r.opening_debit,r.opening_credit,r.period_debit,r.period_credit,r.closing_debit,r.closing_credit]));
 add('税费账簿核对',['期间','科目代码','税费科目','期初借方','期初贷方','本期借方','本期贷方','期末借方','期末贷方'],taxRows,['text','text','text',...Array(6).fill('money')],['本页为实际税费明细科目余额；并非自动生成申报表。与下列原生试算和原件适用条件并列复核，不能仅凭应交税费总额认定各税种已处理。']);
 const taxKinds={vat_general:'一般计税增值税',vat_small:'小规模增值税',surcharges:'附加税费',cit_prepayment:'企业所得税预缴',salary_pit_cumulative:'工资薪金个人所得税',stamp_sale:'买卖合同印花税'};
 const amountLabels={due:'本期应纳金额',taxableBase:'计税基础',grossTax:'减免前税额',outputVat:'销项税额',certifiedInputVat:'本期可抵扣进项',availableCredit:'可用抵扣金额',dueBeforePrepayment:'抵减预缴前应纳金额',prepaymentUsed:'本期使用预缴',carryCredit:'期末留抵',unusedPrepayment:'尚未使用预缴',salesExcludingVat:'不含税销售额',surchargeBase:'附加计税基础',urban:'城市维护建设税',education:'教育费附加',localEducation:'地方教育附加',priorPrepaid:'累计已预缴',cumulativeIncome:'累计工资收入',basicDeduction:'累计基本减除费用',cumulativeTax:'累计应纳税额',currentWithholding:'本期应预扣',overwithheldNotRefunded:'尚未退还多扣税额'};
 add('税费计算依据',['期间','税费类别','计算项目','原生计算金额','引擎实际采用规则','未核条件'],groups.filter(g=>g.accepted&&g.result?.resultOrigin==='conditional_summary_engine').flatMap(g=>Object.entries(g.result.amounts??{}).map(([key,value])=>[g.result.period,taxKinds[g.result.kind]??'其他税费',amountLabels[key]??'其他计算金额（详见后台原始结果）',value,(g.engineRules?.sources??[]).map(r=>`${r.title}；${r.locator}`).join('\n'),(g.result.conditions??[]).map(c=>c.meaning).join('\n')])),['text','text','text','money','text','text'],['仅展示实际执行并保留原件字段映射的确定性计算；多情景或缺少条件时不替人选择税额。计算结果与账簿税费的对应关系需要逐项复核。']);
 add('固定资产',['资产名称','原值','预计净残值率','使用月数','开始计提期间','期初累计折旧','账务状态'],snapshot.assets.map(a=>[a.name,a.original_cost,a.residual_rate,a.useful_life_months,a.start_period,a.opening_accumulated,a.ledger_status==='booked'?'已入账':'待核']),['text','money','number','integer','text','money','text']);
 const businessVouchers=[...new Set(snapshot.entries.filter(e=>e.status==='posted'&&e.kind!=='carryforward'&&e.kind!=='depreciation').map(e=>e.voucher_id))];
 add('凭证参数覆盖',['业务凭证标识','分录行','应核字段','实际值','来源记录','说明'],businessVouchers.flatMap(id=>{const entries=snapshot.entries.filter(e=>e.voucher_id===id),matching=groups.filter(g=>g.accepted&&g.voucherId===id).sort((a,b)=>(b.voucherCoverage?.fields.filter(f=>f.covered).length??0)-(a.voucherCoverage?.fields.filter(f=>f.covered).length??0)),coverage=matching[0]?.voucherCoverage??voucherCoverage(entries,{mappings:[]});return coverage.fields.map(f=>[voucherLabel(entries[0]),f.line,f.label,display(f.value),f.covered?'已记录，含义待复核':'缺少依据',f.reason]);}),['text','integer','text','text','text','text']);
 add('勾稽检查',['期间','检查内容','账簿或表内金额','应对应金额','差额','结论','说明'],checks.map(r=>[r.period??'季度',r.label,r.actual??null,r.expected??null,r.difference??null,r.status,r.reason??'']),['text','text','money','money','money','text','text']);
 return sheets;
}
export function renderQuarterReview(bundle){
 const table=(columns,rows)=>`<div class="scroll"><table><thead><tr>${columns.map(x=>`<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(x=>`<td>${esc(display(x))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
 const sources=source=>source.kind==='native_calculation'?`<section class="source"><h4>原生计算结果字段（非原件） · ${esc(source.location)}</h4>${table(source.headers[0],source.rows.map(r=>r.values))}<p>采用的计算金额：${esc(display(source.selectedValue))}。已核对同一账套、期间、计算结果和来源版本；不代表上游业务选择已人审。</p><p>原生核算依据：${esc((source.calculation.ruleSources??[]).map(r=>r.title??'所引用原生核算模块规则').join('；'))}</p>${source.upstreamMappings?.length?source.upstreamMappings.map(r=>`<h4>计算时的输入选择：${esc(r.target.label)}；实际值 ${esc(display(r.actualValue))}</h4>${r.sources.map(sources).join('')}`).join(''):'<p class="notice">该计算调用未保存可展开的原件字段结构映射。后台有原始输入及规则记录，此项来源语义仍需深入核查。</p>'}<details><summary>计算调用索引</summary><pre>${esc(JSON.stringify(source.calculation,null,2))}</pre></details></section>`:`<section class="source"><h4>${esc(source.fileName)} · ${esc(source.location)}</h4>${source.headers.map((h,i)=>`<p>原始表头第${i+1}层</p>${table(h,source.rows.map(r=>r.values))}`).join('')}<p>选取原值：<strong>${esc(display(source.selectedValue))}</strong></p><p class="muted">${source.materialReads?.length?'此前资料读取已记录，读取时间：'+source.materialReads.map(r=>esc(r.capturedAt)).join('；'):'未关联到执行前的独立资料读取记录；此处结构来自业务调用前实读，不能代替此前阅读证明。'}</p></section>`;
 const cards=bundle.evidenceGroups.map(g=>`<details class="card"><summary>${esc(g.businessReference)} · ${esc(g.evidence.businessLabel)} · ${g.businessStatus??(g.accepted?'调用已返回，业务含义待核':'执行或来源需要核查')}</summary><p>采用方法：${esc(g.evidence.method)}</p>${g.evidence.rules.map(r=>`<p>选择依据：${esc(r.title)} ${esc(r.locator??'')}；${esc(r.reason)}${safeUrl(r.url)?` <a href="${esc(safeUrl(r.url))}" target="_blank" rel="noopener">查看依据原文</a>`:''}</p>`).join('')}<p class="muted">上述适用理由为业务处理时的选择；不代表系统已经完成法律适用审定。</p>${(g.engineRules?.sources??[]).map(r=>`<p>确定性引擎实际采用：${esc(r.title)}；${esc(r.locator)}${safeUrl(r.url)?` <a href="${esc(safeUrl(r.url))}" target="_blank" rel="noopener">查看规则原文</a>`:''}</p>`).join('')}${g.evidence.mappings.map(r=>`<article><h3>来源结构与参数选择</h3>${r.sources.map(sources).join('')}${table(['工具参数含义（固定合同）','实际科目','业务说明','实际传入值','转换方式','核对情况'],[[r.target.label,r.target.accountCode??'不涉及科目',r.parameterLabel,display(r.actualValue),transformLabels[r.transform],r.valueMatched===true?'数值一致，语义待核':r.valueMatched===false?'数值不一致':'业务选择待核']])}<p>选取理由：${esc(r.reason??'尚未说明')}</p></article>`).join('')}${(g.evidence.cashFlowAllocations??[]).map(a=>`<article><h3>现金流项目选择：${esc(a.item)}</h3><p>分配金额：${esc(a.amount)}元；选择理由：${esc(a.reason)}</p>${a.sources.map(sources).join('')}</article>`).join('')}<p>${esc(g.voucherBinding)}</p><details><summary>需要追查时展开技术调用索引</summary><pre>${esc(JSON.stringify({工具:g.tool,调用编号:g.callId,开始时间:g.startedAt,参数捕获时间:g.evidence.capturedAt,引擎规则:g.engineRules},null,2))}</pre></details></details>`).join('');
 const sheetHtml=bundle.sheets.filter(s=>!['规则与参数','原件结构','已知缺件及影响'].includes(s.name)).map((s,i)=>`<${i===0?'section':'details'} class="card">${i===0?`<h2>${esc(s.title)}</h2>`:`<summary>${esc(s.title)}</summary>`}${s.notes.map(n=>`<p class="muted">${esc(n)}</p>`).join('')}${table(s.columns,s.rows)}</${i===0?'section':'details'}>`).join('');
 const issueSheet=bundle.sheets.find(s=>s.name==='已知缺件及影响');const issueHtml=issueSheet?.rows.length?`<section class="card notice"><h2>已知缺件及影响</h2><p>以下是工具已记录的未完整处理事项，不等于企业未认证、无扣除资格或原件一定缺失。原因需区分资料事实与工具字段表达限制。当前利润等账表金额为账内暂列，尚不可定稿；影响金额未知，账表平衡不能替代业务完整性核对。</p>${table(issueSheet.columns,issueSheet.rows)}${issueSheet.notes.map(n=>`<p>${esc(n)}</p>`).join('')}<details><summary>原始问题索引（深入核查）</summary>${table(['核算记录','调用编号','原始问题码','记录数量'],(bundle.businessIssues??[]).map(r=>[r.businessReference,r.callId,r.code,r.count]))}</details></section>`:'';
 return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>季度账务复核</title><style>body{font:16px/1.6 "Microsoft YaHei",sans-serif;background:#f3f5f8;color:#172c45;margin:auto;max-width:1360px;padding:28px}h1,h2,h3{color:#153b5c}summary{cursor:pointer;font-weight:700;padding:12px}.card{background:white;border:1px solid #d9e1e9;border-radius:8px;padding:18px;margin:14px 0}.scroll{overflow:auto}table{border-collapse:collapse;min-width:100%;font-size:14px}td,th{border:1px solid #dce2e8;padding:8px 12px;text-align:left;vertical-align:top;white-space:pre-wrap;min-width:95px}th{background:#eaf0f6}.source{border-left:4px solid #008b8b;padding:8px 16px;background:#f4faf9;margin:16px 0}.muted{color:#5a6470;font-size:14px}article{border-top:1px solid #ddd;margin-top:22px}.notice{padding:14px;background:#fff1d6}a{color:#006c9c}</style><h1>${esc(bundle.accountSet.name)} · 季度账务复核</h1><p>${esc(bundle.periods[0])}至${esc(bundle.periods.at(-1))}　人民币，金额单位：元${bundle.traceVersion?'　追溯版本 '+esc(bundle.traceVersion):''}</p><p class="notice">重点核对原件表头、实际参数含义和适用条件。计算及账表勾稽由固定程序核对；有差额、未分类或缺资料的项目保持待处理。报告记录的是账簿状态，不代表已获人工批准或已向税局申报。</p>${sheetHtml.slice(0,sheetHtml.indexOf('<details'))}${issueHtml}<h2>规则与参数复核</h2>${cards||'<p class="notice">尚无可与当前账库关联的调用前字段映射，不能以账表平衡代替业务依据。</p>'}<h2>完整账表与核对明细</h2>${sheetHtml.slice(sheetHtml.indexOf('<details'))}<footer class="muted">本报告使用同一账簿读取快照；结转前余额由同一快照剔除本月实际损益结转重建。后台保留原件结构、字段映射、工具调用及版本记录；数据和规则适用性仍需复核。</footer></html>`;
}
function withQuarterTraceDb(binding, fn) {
 assertRestoreOpenPath(binding.dbPath);
 const db=new DatabaseSync(binding.dbPath);
 try {
  assertRestoreWritable(db);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
  const actual=db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').get()?.instance_id;
  if(actual!==binding.scope.databaseInstanceId)fail('finance_quarter_scope_changed','读取期间账库身份发生变化，请重新核对目标。');
  return withReportTraceTransaction(db,()=>fn(db));
 } finally { db.close(); }
}

const originalPosition = source => source.originalId && JSON.stringify([source.originalId, source.location]);

function findCashLineClaims(entries, allocations, originalBasis) {
 const fields = new Map();
 for(const entry of entries){
  const pointer='/entries/'+(entry.lineNo-1)+'/'+entry.field;
  const matches=(originalBasis?.mappings??[]).filter(m=>m.inputPointer===pointer);
  if(matches.length!==1||!matches[0].valueMatched||!['identity','import-amount'].includes(matches[0].transform))continue;
  for(const source of matches[0].sources){
   const key=originalPosition(source);
   if(!key)continue;
   if(!fields.has(key))fields.set(key,[]);
   fields.get(key).push(entry);
  }
 }
 const candidates=new Map(), claims=new Map();
 for(const allocation of allocations){
  const matches=allocation.sources.map(source=>fields.get(originalPosition(source)));
  if(!matches.length||matches.some(lines=>lines?.length!==1))continue;
  const cashLines=[...new Set(matches.map(([entry])=>entry))];
  if(cashLines.reduce((sum,entry)=>sum+BigInt(entry.amountMinor),0n)!==storedCents(allocation.amount))continue;
  candidates.set(allocation,cashLines);
  for(const entry of cashLines)claims.set(entry,(claims.get(entry)??0)+1);
 }
 return new Map([...candidates].filter(([,entries])=>entries.every(entry=>claims.get(entry)===1)));
}

function recordQuarterCashFlows(record, month, sourceTransactions, lines, root, lookupBasis) {
 const byDirection=Map.groupBy(sourceTransactions.filter(t=>t.status==='classified'),t=>t.voucherId+':'+t.direction);
 for(const transactions of byDirection.values()){
  const entries=transactions[0].cashEntries;
  const allocations=transactions.map(t=>({...t,sources:t.sources.map(source=>traceSource(source,root))}));
  const byItem=Map.groupBy(allocations,t=>t.item);
  const claims=byItem.size>1&&entries.length>1 ? findCashLineClaims(entries,allocations,lookupBasis(transactions[0].voucherId)) : new Map();
  const claimedEntries=new Set([...claims.values()].flat());
  const available=entries.filter(entry=>!claimedEntries.has(entry));
  const pending=allocations.filter(part=>!claims.has(part));
  const amountOf=rows=>rows.reduce((sum,t)=>sum+storedCents(t.amount),0n);
  // 已归属的分录从候选扣除。剩余金额只属于一个项目且对平时，可以按剩余分录归集。
  const residualItem=claimedEntries.size&&pending.length&&pending.every(t=>t.item===pending[0].item)
   &&amountOf(pending)===available.reduce((sum,entry)=>sum+BigInt(entry.amountMinor),0n) ? pending[0].item : null;
  for(const [item,parts] of byItem){
   const rowKey='quarter:line:'+lines.get(item), {voucherId,direction,original}=parts[0];
   const emit=(entry,amount,adopted,method,cashEntries=entries)=>{
    const basis={
     direction,original:yuan(original),cashEntries,sources:adopted.flatMap(t=>t.sources),method,
     reason:adopted.length===1?adopted[0].reason:null, reasons:adopted.map(t=>t.reason),
     operands:{directionTotal:yuan(original),classifiedParts:adopted.map(t=>yuan(storedCents(t.amount)))},
     attribution:entry?'identified':'unresolved',
     ...(entry?{lineNo:entry.lineNo,field:entry.field,accountCode:entry.code}:{}),
    };
    record(rowKey,month,{voucherId,entryId:entry?.entryId,amount,basis});
   };
   if(byItem.size===1){
    for(const entry of entries)emit(entry,BigInt(entry.amountMinor),parts,'该格分类覆盖同方向全部现金分录');
   }else if(entries.length===1){
    emit(entries[0],amountOf(parts),parts,'同方向仅一条现金分录');
   }else{
    const unresolved=[];
    for(const part of parts){
     const matched=claims.get(part);
     if(!matched){unresolved.push(part);continue;}
     for(const entry of matched)emit(entry,BigInt(entry.amountMinor),[part],'分类金额和分录金额采用同版原件的同一字段');
    }
    if(unresolved.length&&item===residualItem){
     for(const entry of available)emit(entry,BigInt(entry.amountMinor),unresolved,'扣除已归属分录后，该格覆盖剩余现金分录',available);
    }else if(unresolved.length)emit(null,amountOf(unresolved),unresolved,'按当时记录的分类金额归集',available);
   }
  }
 }
}

function publishQuarterTrace(binding, bundle, trace, plans) {
 withQuarterTraceDb(binding, db => {
  const current=db.prepare('SELECT id FROM report_trace_versions WHERE version=? AND account_set_id=? AND period=? AND reports IS NULL')
    .get(trace.version,binding.scope.accountSetId,binding.scope.period);
  if(current?.id!==trace.id)fail('finance_quarter_scope_changed','季度追溯快照不存在或账套不匹配。');
  const root=trustedSourceRootForTrace(db,binding.scope.accountSetId,process.env.FINANCE_SOURCE_ROOT);
  const record=traceFlowRecorder(db,trace.id);
  const lines=new Map(SMALL_CASH_FLOW_ITEMS.map(([label],i)=>[label,i+1]));
  const readBasis=db.prepare('SELECT basis FROM report_trace_vouchers WHERE snapshot_id=? AND voucher_id=?');
  const lookupBasis=voucherId=>JSON.parse(readBasis.get(trace.id,voucherId)?.basis??'null');
  for(const month of bundle.cashFlow.months){
   recordQuarterCashFlows(record,month.period,month.transactions??[],lines,root,lookupBasis);
  }
  const cashCodes=weightsOf(bundle.accounts.map(a=>a.code).filter(isQuarterCashAccount));
  finalizeTraceVersion(db,trace.id,quarterTraceSheets(bundle,plans,cashCodes));
 });
}

export async function buildQuarterReview({target,dbPath=process.env.FINANCE_DATABASE_PATH,auditDir=financeAuditDirectory(),outputDir=process.env.FINANCE_REPORT_DIR??join(auditDir,'reports')}={}){
 if(!/^202[67]-(03|06|09|12)$/.test(target?.period??''))fail('finance_quarter_period_invalid','请选择季度结束月份。');
 const binding=resolveDirectFinanceTarget(target,dbPath),worker=join(dirname(fileURLToPath(import.meta.url)),'quarter-review-worker.mjs');
 const traceVersion=randomUUID();
 try {
 const {trace,plans,...snapshot}=JSON.parse(execFileSync(process.execPath,[worker,binding.dbPath,String(target.accountSetId),target.period,traceVersion],{env:{...process.env,NODE_NO_WARNINGS:'1'},encoding:'utf8',maxBuffer:64*1024*1024,windowsHide:true,timeout:60000}));
 if(JSON.stringify(snapshot.scope)!==JSON.stringify(binding.scope)){
  if(Object.keys(binding.scope).some(k=>snapshot.scope[k]!==binding.scope[k]))fail('finance_quarter_scope_changed','读取期间账库身份发生变化，请重新核对目标。');
 }
 if(snapshot.months.some(m=>!m.missing&&m.reports['trial-balance'].accountingContext.profileId!=='small-2011-basic-v1'))fail('finance_quarter_profile_unsupported','本季度复核包当前支持小企业会计准则账套，其他准则须另核报表格式。');
 const {groups,businessIssues,omitted}=await evidenceFor(snapshot,auditDir,binding.dbPath),cashFlow=buildQuarterCashFlow(snapshot,groups),checks=[];
 const add=(period,label,actual,expected,reason='')=>checks.push({period,label,actual,expected,difference:difference(actual,expected),status:c(actual)===c(expected)?'通过':'需要处理',reason});
 for(const month of snapshot.months){if(month.missing){checks.push({period:month.period,label:'期间资料及账簿',status:'未完成',reason:'缺少该月账簿或登记期间。'});continue;}
  const reports=month.reports,tb=reports['trial-balance'].data,bs=reports['balance-sheet'].data,pl=reports['income-statement'].data,entries=snapshot.entries.filter(e=>e.period===month.period);
  for(const [key,label]of [['opening','期初'],['period','本期发生'],['closing','期末']])add(month.period,`${label}借贷平衡`,tb.totals[key+'_debit'],tb.totals[key+'_credit']);
  add(month.period,'资产＝负债＋所有者权益',bs.totals.assets,m(c(bs.totals.liabilities)+c(bs.totals.equity)));
  const carry=entries.filter(e=>e.kind==='carryforward'&&e.status==='posted'&&e.code==='3103');add(month.period,'净利润与本年利润结转',pl.current['净利润'],m(c(sum(carry,'credit'))-c(sum(carry,'debit'))),'仅普通月度损益结转；不能以年度利润分配代替。');
  const cf=cashFlow.months.find(x=>x.period===month.period);add(month.period,'现金收付与现金账簿变动',cf.ledgerDifference,0);add(month.period,'现金流分类与实际现金变动',cf.classificationDifference,0);checks.push({period:month.period,label:'现金流分类完整性',status:cf.complete?'通过':'需要处理',reason:cf.complete?'各实际收付已有原件及分类选择，分类理由仍待人审。':`${cf.unknown.length}笔现金收付尚未完整分类。`});
  checks.push({period:month.period,label:'月末结账状态',status:month.status==='closed'?'通过':'未完成',reason:month.status==='closed'?'账库当前期间已关闭。':'账库当前期间尚未关闭。'});
  checks.push({period:month.period,label:'草稿凭证清零',status:entries.some(e=>e.status==='draft')?'需要处理':'通过',reason:`草稿分录${entries.filter(e=>e.status==='draft').length}条。`});
  checks.push({period:month.period,label:'原生报表映射范围',status:[reports['balance-sheet'],reports['income-statement']].every(r=>r.reportStatus.complete)?'通过':'需要处理',reason:'核对准则映射是否支持全部实际科目；不等于来源完整性。'});
 }
 const postedIds=[...new Set(snapshot.entries.filter(e=>e.status==='posted'&&e.kind!=='carryforward'&&e.kind!=='depreciation').map(e=>e.voucher_id))],bound=new Set(groups.filter(g=>g.accepted&&g.voucherId&&g.voucherCoverage?.complete).map(g=>g.voucherId));
 checks.push({label:'业务凭证字段映射覆盖',status:postedIds.length===0?'无法判断':postedIds.every(id=>bound.has(id))?'通过':'需要处理',reason:postedIds.length===0?'没有实际已过账业务凭证，不能据此认定资料或业务完整。':`${postedIds.filter(id=>bound.has(id)).length}/${postedIds.length}份业务凭证的每条科目选择及非零金额具有来源记录；语义及处理规则仍待人工复核。`});
 for(const period of snapshot.periods){const issues=businessIssues.filter(r=>r.period===period);if(issues.length)checks.push({period,label:'已知核算缺件及影响',status:'需要处理',reason:`核算记录保留${issues.reduce((n,r)=>n+r.count,0)}项问题；解决情况待核，成本、利润或计税基础影响金额未知，详见已知缺件及影响。`});}
 checks.push({label:'业务原件完整性与规则适用',status:'待人工复核',reason:'逐值匹配及账表勾稽无法证明资料真实完整，也不能替代字段含义和规则适用判断。'});
 checks.push({label:'现金流分类政策确认',status:cashFlow.classificationPolicy.status,reason:cashFlow.classificationPolicy.reason});
 if(omitted)checks.push({label:'后台记录覆盖',status:'未完成',reason:'调用记录超过本次扫描上限。'});
 const bundle={...snapshot,traceVersion,version:'chinese-quarter-review/1',snapshotVersion:snapshot.version,generatedAt:new Date().toISOString(),evidenceGroups:groups,businessIssues,cashFlow,checks,sheets:makeSheets(snapshot,groups,cashFlow,checks,businessIssues),review:{approved:false,submittable:false,unresolved:checks.filter(c=>c.status!=='通过').length}};
 const root=directory(outputDir),folder=join(root,new Date().toISOString().replace(/[-:.]/g,'')+'_'+randomUUID());mkdirSync(folder);
 const bundleRef=join(folder,'账表数据.json'),reportRef=join(folder,'季度账务复核.html'),bundleData=Buffer.from(JSON.stringify(bundle,null,2)+'\n'),bundleSha256=sha(bundleData),bundleBytes=bundleData.length;writeFileSync(bundleRef,bundleData,{flag:'wx',mode:0o600});writeFileSync(reportRef,renderQuarterReview(bundle),{flag:'wx',mode:0o600});
 publishQuarterTrace(binding,bundle,trace,plans);
 annotateFinanceCall({scope:binding.scope,configuredTarget:{databasePath:binding.dbPath,accountSetId:target.accountSetId},artifactRefs:[reportRef,bundleRef],codeDigest:sha(readFileSync(fileURLToPath(import.meta.url)))});
 return {version:'chinese-quarter-review-result/1',traceVersion,reportRef,bundleRef,bundleSha256,bundleBytes,summary:{报告:'季度账务复核',期间:`${snapshot.periods[0]}至${snapshot.periods[2]}`,工作表数量:bundle.sheets.length,待核对项目:bundle.review.unresolved,状态:'待人工复核',已提交申报:false},snapshotDigest:snapshot.snapshotDigest};
 } catch (error) {
  try {
   withQuarterTraceDb(binding,db=>db.prepare('DELETE FROM report_trace_versions WHERE account_set_id=? AND version=? AND reports IS NULL')
    .run(binding.scope.accountSetId,traceVersion));
  } catch { /* 仍保留出表的原始错误。未完成的版本对查询不可见。 */ }
  throw error;
 }
}
