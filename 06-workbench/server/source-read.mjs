#!/usr/bin/env node
// 从本机原件取得可公开给宿主的字段位置。读取和检查计划都不打开业务库。
import { parseArgs } from 'node:util';
import { readLocalPlan, readLocalSource } from './source-read-file.mjs';
import { readPlanError } from './source-read-plan.mjs';

try {
  const {values} = parseArgs({options:{kind:{type:'string'}, source:{type:'string'}, plan:{type:'string'},
    offset:{type:'string'}, limit:{type:'string'}, pin:{type:'boolean'}, help:{type:'boolean'}}});
  if (values.help) {
    console.log('node server/source-read.mjs --kind bank|bank-material|invoice|invoice-lines|legacy-meta|legacy-accounts|legacy-openings|legacy-vouchers|vat --source 原件 [--offset 0 --limit 30] [--plan 位置计划.json] [--pin 仅旧账]');
    if (values.kind==='vat') console.log('申报表计划用 columns 标记金额列。moneyUnits 中每项填写原件位置 table、area（body 或 metadata）、row、column，再以 appliesTo 指明整表（table）或对应的金额字段。行列从 1 起算。逐栏或逐行印单位时，引用实际适用于本月金额的单位格。');
  } else if (values.pin) {
    if (!['legacy-meta','legacy-accounts','legacy-openings','legacy-vouchers'].includes(values.kind) || !values.source || !values.plan)
      throw readPlanError();
    const {pinLegacyReadPlan} = await import('./legacy-read-plan.mjs');
    const {kind,sourceSha256,planSha256} = await pinLegacyReadPlan(values.source,values.plan,{kind:values.kind});
    console.log(JSON.stringify({kind,sourceSha256,planSha256,planValidated:true}));
  } else {
    const {kind} = values;
    const options = {kind,offset:Number(values.offset ?? 0),limit:Number(values.limit ?? 30)};
    if (values.plan !== undefined) options.readPlan = readLocalPlan(values.plan).plan;
    const source = readLocalSource(values.source,undefined,{root:process.env.FINANCE_SOURCE_ROOT});
    let inspect;
    if (kind === 'bank') ({inspectBankSource:inspect} = await import('./bank-statement-source.mjs'));
    else if (kind === 'bank-material') ({inspectBankMaterialSource:inspect} = await import('./bank-material-read-plan.mjs'));
    else if (kind === 'invoice' || kind === 'invoice-lines') ({inspectInvoiceSource:inspect} = await import('./invoice-read-plan.mjs'));
    else if (['legacy-meta','legacy-accounts','legacy-openings','legacy-vouchers'].includes(kind))
      ({inspectLegacySource:inspect} = await import('./legacy-read-plan.mjs'));
    else if (kind === 'vat') ({inspectReturnSource:inspect} = await import('./return-read-plan.mjs'));
    else throw readPlanError();
    console.log(JSON.stringify(await inspect(source,options)));
  }
} catch (error) {
  // 只返回稳定提示和原件的数字坐标，底层诊断可能含客户路径或单元格原文。
  const code = /^[a-z][a-z_]{1,64}$/u.test(error?.code) ? error.code : 'source_read_failed';
  const hints = {
    source_read_plan_source_changed:'重新读取当前原件，核对位置后使用本次 sourceSha256。',
    source_read_plan_field_conflict:'对照字段所属方和实际列，纠正调换、缺失或重复的映射。',
    source_read_plan_pair_unproved:'请对照原件检查整行的标签和值；不能确定属于哪一方时请在本机核对。',
    source_read_plan_field_unproved:'原件中有多个无法区分的字段。请在本机核对原表头与业务含义后再办理。',
    source_read_plan_skipped_data:'请核对表头前的记录及完整数据范围。',
    vat_form_amount_scope_unverified:'请对照原件核实金额栏、原文单位及其适用范围，在申报表计划的 moneyUnits 中引用声明位置。',
    vat_form_amount_unit_missing:'请补充该金额列在原件上的单位依据，再核对读取计划。',
    vat_form_scope_unverified:'请在本机核对原表印列的纳税人和申报期间。',
    vat_form_field_unverified:'请核对原表的项目、栏次和金额列。',
  };
  const location={};
  if (code.startsWith('vat_')) {
    for (const key of ['table','page','row','line','column']) {
      const n=error?.location?.[key];
      if (Number.isSafeInteger(n) && n>0) location[key]=n;
    }
    const area=error?.location?.area;
    if (area==='body' || area==='metadata') location.area=area;
  }
  const field=code==='vat_form_amount_unit_missing' && ['generalCurrent','refundCurrent'].includes(error.field) ? error.field : undefined;
  console.error(JSON.stringify({ok:false,code,hint:field?error.hint:hints[code],field,...(Object.keys(location).length>0 && {location})}));
  process.exitCode = 3;
}
