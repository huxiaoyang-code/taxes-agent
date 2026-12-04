// 生成第 5 环改造前签发过的 12 个月合成资料，按固定顺序绑定同一原件。
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {OBLIGATION_IDS} from '../../server/agency-rule-catalog.mjs';
import {writeJson} from './refactor-baseline-case.mjs';
import {sha} from './refactor-baseline-seal.mjs';

export const months = Array.from({length:12},(_,i)=>'2026-'+String(i+1).padStart(2,'0'));

export function annualInputs(dir,scope) {
  const firm = {kind:'company',industry:'service',profileId:'small-2011-basic-v1',businessStartDate:'2026-01-01',
    vatStatus:'small',vatPeriod:'monthly',vatReliefWaived:false,incomeLevyMethod:'actual_accounts',
    bookkeepingMethod:'double_entry',region:'not-yet-verified'};
  const facts = [];
  function row(id,type,date,body) {
    return {id,type,date,enterpriseKey:scope.enterpriseKey,businessIdentity:{issuerKey:'SYNTHETIC',documentNumber:id,event:type},...body};
  }
  for (const [i,period] of months.entries()) {
    const records = [];
    if (i===0) {
      const absent = {present:false,reason:'合成完整清单无该事项',sourceRefs:[{kind:'source',locator:'fixture',digest:'a'.repeat(64)}]};
      records.push(row('ENTITY','entity',period+'-01',{entity:firm}),
        row('INVENTORY','obligation_inventory',period+'-01',{activities:Object.fromEntries(OBLIGATION_IDS.map(id=>[id,absent]))}),
        row('INCOME','income_evidence',period+'-01',{lossCarryforwardVerified:true,noPriorLosses:true,otherAdjustmentsComplete:true,
          restrictedIndustry:false,citFilingFrequency:'monthly',citPrepaymentMethod:'actual_profit',prepaymentAdjustmentsComplete:true}),
        row('LOCATION','tax_location',period+'-01',{classification:'city'}));
    }
    records.push(row('COVER-'+period,'period_coverage',period+'-28',{period,complete:true,accountsCovered:true,unbilledSalesCovered:true,bankCovered:true}),
      row('STAFF-'+period,'quarter_profile',period+'-28',{asOfDate:period+'-28',quarter:'2026-Q'+Math.ceil((i+1)/3),
        startStaff:0,endStaff:0,startAssets:'10000.00',endAssets:'10000.00'}));
    if (i<2) records.push(row('SERVICE-'+period,'service_complete',period+'-10',{taxJurisdiction:'domestic',specialVatTreatment:'ordinary',
      sequence:10,accepted:true,collectionRight:true,work:[{units:'1',unitPrice:'10000.00',priceIncludesVat:false}],invoiceKind:'ordinary',settlement:'unpaid'}));
    if (i===11) {
      for (const [id,gross,taxNature] of [['ENTERTAIN','1000.00','entertainment'],['FINE','200.00','fine']]) {
        records.push(row(id,'expense',period+'-10',{sequence:1,use:'admin',gross,net:gross,invoiceTax:'0.00',
          inputVatTreatment:'non_deductible',settlement:'unpaid',benefitPeriod:period,taxNature}));
      }
    }
    const offset = facts.length;
    facts.push(...records);
    writeJson(join(dir,period+'.json'),{version:'agency-raw-facts/1',scope:{...scope,period},
      records:records.map((record,j)=>({...record,originalRefs:[{originalId:'ORIGINAL',locator:'/facts/'+(offset+j),extractionReason:'合成原件列示对应业务与金额'}]}))});
    writeJson(join(dir,'manifest-'+period+'.json'),{version:'agency-business-materials/1',scope:{...scope,period},
      originals:[{id:'ORIGINAL',path:'original.json'}],sources:months.slice(0,i+1).map(p=>({path:p+'.json'}))});
  }
  writeJson(join(dir,'original.json'),{synthetic:true,facts});
  return months.map(period=>join(dir,'manifest-'+period+'.json'));
}

export function checkAnnualInputs(dir) {
  const inventory = readdirSync(dir).sort().map(name=>({name,sha256:sha(readFileSync(join(dir,name)))}));
  const fingerprint = sha(JSON.stringify(inventory));
  assert.equal(inventory.length,25);
  assert.equal(fingerprint,'3bf50909ae153f4c1cafd3271a06ca2e8cb7fa3f7b35da0871440e207131c94b','年度资料与改造前留存的原件、事实、清单有差异');
  return fingerprint;
}
