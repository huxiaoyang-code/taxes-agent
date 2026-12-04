// 读取旧账原件，按原行、原列生成原导入器接受的 CSV。此模块不打开账库。
import {readFileSync, writeFileSync} from 'node:fs';
import {basename, extname, resolve} from 'node:path';
import {readCsvRecords} from './bank-import.mjs';
import {parseCsv} from './csv-rows.mjs';
import {canonicalEnterpriseKey} from './enterprise-identity.mjs';
import {readLocalPlan, readLocalSource} from './source-read-file.mjs';
import {describeReadLayout, hasUnsupportedMoneyUnit, readPlanColumns, readPlanError, readPlanRow, sourceReadDigest, validateReadPlan} from './source-read-plan.mjs';

const slots = ['meta', 'accounts', 'openings', 'vouchers'];
const layouts = {
  'legacy-meta': ['key','value'],
  'legacy-accounts': ['code','name','category','direction'],
  'legacy-openings': ['code','debit','credit'],
  'legacy-vouchers': ['period','date','word','number','summary','code','debit','credit'],
};
const metaLabels = {
  name:'账套名称', taxpayer_type:'纳税人性质', accounting_standard:'会计准则', start_period:'启用期间',
};
const requiredFields = {
  'legacy-meta': ['key','value'], 'legacy-accounts': ['code','name'],
  'legacy-openings': ['code','debit','credit'], 'legacy-vouchers': ['period','code','debit','credit'],
};
const fieldLabels = {
  code:['科目编码','科目代码','编码','accountcode'],
  name:['科目名称','名称','accountname'], category:['类别','科目类别'], direction:['方向','余额方向'],
  debit:['借','借方','期初借方','借方余额','借方金额','dr'], credit:['贷','贷方','期初贷方','贷方余额','贷方金额','cr'],
  period:['期间','会计期间'], date:['日期','凭证日期'], word:['字号','凭证字'], number:['凭证号','凭证编号','号码'],
  summary:['摘要'], key:['键','项目','字段','项目名'], value:['值','内容','项目值'],
  bookName:['账套名称','企业名称','公司名称','enterprisename'],
  taxpayer_type:['纳税人性质','纳税人类型'], accounting_standard:['会计准则'], start_period:['启用期间'],
  enterpriseKey:['企业标识','企业身份','企业编号','统一社会信用代码','纳税人识别号','税号'],
  accountSetId:['账套编号','账套编码','账套ID'], bankAccount:['银行账号','银行账户','账户号码','bankaccountid'],
  counterparty:['客户编号','客户编码','供应商编号','供应商编码','往来编号','对方科目','对应科目','对方科目编码'],
  currency:['币种','货币','记账本位币','货币代码'], unit:['金额单位','货币单位','计价单位','计量单位','单位'],
};
const normalize = value => String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/[\s_]/gu,'');
const meanings = new Map(Object.entries(fieldLabels).flatMap(([field, labels]) =>
  [field,...labels].map(label => [normalize(label),field])));
function classify(value, kind) {
  const label = normalize(value);
  let field = meanings.get(label);
  // 明示借贷、企业或科目编号的复合标题同样不能改派至相反的业务字段。
  if (!field) {
    const debit = /借(?:方|栏|列|项)|debit|^dr(?:amount|value)$/u.test(label);
    const credit = /贷(?:方|栏|列|项)|credit|^cr(?:amount|value)$/u.test(label);
    if (debit && !credit) field = 'debit';
    else if (credit && !debit) field = 'credit';
    else if (/(?:对方|对应|往来)科目/u.test(label)) field = 'counterparty';
    else if (/科目(?:编码|代码|编号)/u.test(label)) field = 'code';
    else if (/科目名称/u.test(label)) field = 'name';
    else if (/(?:账号|账户号|银行账户)/u.test(label)) field = 'bankAccount';
  }
  if (['debit','credit'].includes(field) &&
      (kind === 'legacy-openings' && /期末|发生额|累计/u.test(label) ||
       kind === 'legacy-vouchers' && /期初|期末|余额|累计/u.test(label))) return 'otherAmount';
  return kind === 'legacy-meta' && field === 'bookName' ? 'name' : field;
}
function fail(code) { throw readPlanError(code); }
function knownKind(kind) { if (!Object.hasOwn(layouts,kind)) fail('source_read_plan_invalid'); }
const hasValue = value => String(value ?? '').trim() !== '';

async function originalTables(source) {
  const {bytes,extension} = source;
  if (!Buffer.isBuffer(bytes) || bytes.length > 5 * 1024 * 1024) fail('source_read_file_unavailable');
  if (extension === '.csv') {
    let text;
    try {
      const bom = bytes.readUInt8(0) * 256 + bytes[1];
      const encoding = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : 'utf-8';
      try { text = new TextDecoder(encoding,{fatal:true}).decode(bytes); }
      catch { if (encoding !== 'utf-8') throw Error(); text = new TextDecoder('gb18030',{fatal:true}).decode(bytes); }
    } catch { fail('source_read_plan_encoding_invalid'); }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) fail('source_read_plan_encoding_invalid');
    const {records,errors} = readCsvRecords(text,{limits:{maxRows:10000,maxColumns:256,maxErrors:1}});
    if (errors.length || records.length > 10000 || records.some(record => record.cells.length > 256))
      fail('source_read_plan_csv_invalid');
    return [{rows:records.map(({cells,line}) => ({cells,location:{row:line}}))}];
  }
  if (extension !== '.xlsx') fail('source_read_plan_format_unsupported');
  const {readInvoiceXlsxTables} = await import('./offline-invoice-xlsx.mjs');
  return readInvoiceXlsxTables(bytes,{typed:true,evidence:true});
}

// 只有原单元格确实设置日历日期显示时才换算序号。科目编码和金额不能忽略会改变显示含义的格式。
function originalCell(row, col, field, table) {
  const value = row.cells[col] ?? '', format = row.cellFormats?.[col];
  if (!hasValue(value) || format === undefined) return value;
  if (['date','period','start_period'].includes(field)) {
    const dayFormat = [14,15,22,30,31].includes(format) || typeof format === 'string' &&
      /^(?:yyyy[-/.]mm?[-/.]dd?|mm?[-/.]dd?[-/.]yyyy|yyyy"年"m{1,2}"月"d{1,2}"日")$/iu.test(format);
    const monthFormat = typeof format === 'string' && /^yyyy(?:[-/.]mm?|"年"m{1,2}"月")$/iu.test(format);
    if ((!dayFormat && !(field !== 'date' && monthFormat)) || !/^\d{1,7}$/u.test(value))
      fail('source_read_plan_cell_format_unsupported');
    const day = Number(value);
    if ((!table.date1904 && (day === 0 || day === 60)) || day > (table.date1904 ? 2957003 : 2958465))
      fail('source_read_plan_cell_format_unsupported');
    const epoch = table.date1904 ? Date.UTC(1904,0,1) : Date.UTC(1899,11,day < 60 ? 31 : 30);
    const iso = new Date(epoch + day * 86400000).toISOString();
    return iso.slice(0,field === 'date' ? 10 : 7);
  }
  if (field === 'debit' || field === 'credit') {
    if (![1,2,3,4,37,38,39,40].includes(format) &&
        !(typeof format === 'string' && /^(?:#,##)?0(?:\.0+)?$/u.test(format)))
      fail('source_read_plan_cell_format_unsupported');
  } else if (format !== 1 && format !== 49) fail('source_read_plan_cell_format_unsupported');
  return value;
}

function confirmDeclaration(field, value, target) {
  if (field === 'unit' || field === 'currency') {
    if (!hasValue(value) || hasUnsupportedMoneyUnit(value,field)) fail('source_read_plan_unit_unsupported');
    return;
  }
  if (!target) return;
  if (field === 'enterpriseKey') {
    if (!target.enterpriseKey || canonicalEnterpriseKey(value) !== target.enterpriseKey) fail('source_read_plan_owner_conflict');
  } else if (field === 'accountSetId') {
    const id = String(value ?? '').trim();
    if (!/^[1-9]\d*$/u.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) !== target.accountSetId)
      fail('source_read_plan_owner_conflict');
  }
}
const declarationField = field => ['enterpriseKey','accountSetId','unit','currency'].includes(field);
function month(value) {
  const match = /^(\d{4})[-/.年](0?[1-9]|1[0-2])月?$/u.exec(String(value ?? '').trim());
  return match && match[1]+'-'+match[2].padStart(2,'0');
}
function headingDeclaration(values) {
  let label, value;
  if (values.length === 2) [label,value] = values;
  else if (values.length === 1) {
    const match = /^([^:：=]+)\s*[:：=]\s*(.+)$/u.exec(values[0]);
    if (match) [,label,value] = match;
  }
  if (!label) return;
  const field = classify(label);
  if (declarationField(field) || field === 'bookName' || field === 'period') return {field,label,value};
}
function checkHeading(values, context) {
  if (context.hasAmounts && values.some(value => hasUnsupportedMoneyUnit(value))) fail('source_read_plan_unit_unsupported');
  const declaration = headingDeclaration(values);
  if (!declaration) return false;
  const {field,label,value} = declaration;
  if (field === 'period' && context.hasAmounts) {
    const declared = month(value);
    if (!declared || context.period && declared !== context.period) fail('source_read_plan_period_conflict');
    context.period = declared;
  } else if (field === 'bookName') {
    const expected = normalize(label) === '账套名称' ? context.target?.bookName : context.target?.enterpriseName;
    if (expected && String(value).trim() !== expected) fail('source_read_plan_owner_conflict');
  } else confirmDeclaration(field,value,context.target);
  return true;
}
function checkPreamble(rows, context) {
  for (const row of rows) {
    const values = row.cells.filter(hasValue);
    if (!values.length) continue;
    if (checkHeading(values,context)) continue;
    // 表头前只容许单格标题或明确的本方抬头。多列业务行不能借选后面的表头跳过。
    if (values.length !== 1 || classify(values[0]) || !/\p{L}/u.test(values[0]))
      fail('source_read_plan_skipped_data');
  }
}

function documentHeadings(tables,selected,context) {
  for (const table of tables) {
    if (table.hidden) continue;
    if (table.issue && !table.rows.length && context.hasAmounts) fail(table.issue);
    const rows = table === selected ? [] : table.rows;
    // 单独的封面只含标题和声明。其他数据工作表的本页月份或计量单位仅适用于其自身。
    const cover = rows.every(row => {
      const values = row.cells.filter(hasValue);
      return values.length <= 1 || headingDeclaration(values);
    });
    for (const row of [...(table.metadata ?? []),...rows]) {
      const values = row.cells.filter(hasValue);
      if (!cover && !values.some(value => /(?:本工作簿|本册|全册|各工作表|所有工作表)/u.test(value))) continue;
      if (row.formulas?.length && values.some(value => {
        const field = classify(String(value).split(/[:：=]/u,1)[0]);
        return declarationField(field) || field === 'bookName' || field === 'period';
      })) fail('xlsx_formula_unsupported');
      checkHeading(values,context);
    }
  }
}

function plannedRows(tables, plan, target) {
  const {kind} = plan, fields = layouts[kind];
  const table = tables[plan.table-1];
  if (table?.issue) fail(table.issue);
  if (table?.mergedRanges?.some(([,lastRow]) => lastRow >= plan.headerRow)) fail('xlsx_structure_unsupported');
  const header = readPlanRow(tables,plan);
  const wideMeta = kind === 'legacy-meta' && !('key' in plan.columns || 'value' in plan.columns);
  const columns = wideMeta ? Object.keys(metaLabels) : fields;
  const labels = readPlanColumns(plan,header.cells,{fields:columns,required:wideMeta ? ['name','start_period'] : requiredFields[kind],
    classify:value => classify(value,kind)});
  if (columns.includes('debit') && !['debit','credit'].some(field => classify(labels[field],kind) === field))
    fail('source_read_plan_field_unproved');
  const positions = columns.map(field => plan.columns[field] === undefined ? -1 : plan.columns[field]-1);
  if ([labels.debit,labels.credit].some(label => hasUnsupportedMoneyUnit(label,'money'))) fail('source_read_plan_unit_unsupported');
  const declarations = header.cells.flatMap((label,i) => declarationField(classify(label)) ? [[i,classify(label)]] : []);
  const context = {target,hasAmounts:fields.includes('debit')};
  documentHeadings(tables,table,context);
  checkPreamble(table.rows.filter(row => row.location.row < plan.headerRow),context);
  const records = [];
  const metaRows = new Map();
  const data = table.rows.filter(row => row.location.row > plan.headerRow && row.cells.some(hasValue));
  if (labels.code && classify(labels.code,kind) !== 'code') {
    // 匿名科目列须能解释每个编码；当另一个无语义标识的列也可充当编码时，不能靠一份位置计划区分。
    const candidate = col => data.length && data.every(row => {
      const text = String(row.cells[col] ?? '').trim();
      return [undefined,1,49].includes(row.cellFormats?.[col]) &&
        !/^\d{4}-\d\d(?:-\d\d)?$/u.test(text) && /^[A-Z\d][A-Z\d._-]*\d[A-Z\d._-]*$/iu.test(text);
    });
    if (!candidate(plan.columns.code-1) || header.cells.some((label,i) => i !== plan.columns.code-1 &&
        hasValue(label) && !classify(label,kind) && candidate(i))) fail('source_read_plan_field_unproved');
  }
  for (const row of data) {
    for (const [i,field] of declarations) confirmDeclaration(field,originalCell(row,i,field,table),target);
    const metaField = kind === 'legacy-meta' && !wideMeta ? classify(row.cells[positions[0]],kind) : null;
    const values = positions.map((i,index) => i === -1 ? '' : originalCell(row,i,
      columns[index] === 'value' ? metaField : columns[index],table));
    if (!values.some(hasValue)) fail('source_read_plan_unmapped_row');
    if (kind !== 'legacy-meta') {
      if (context.period && kind === 'legacy-vouchers' && month(values[columns.indexOf('period')]) !== context.period)
        fail('source_read_plan_period_conflict');
      if (context.period && kind === 'legacy-openings' && target?.openingPeriod && context.period !== target.openingPeriod)
        fail('source_read_plan_period_conflict');
      records.push(values);
      continue;
    }
    if (wideMeta) {
      if (metaRows.size) fail('source_read_plan_meta_ambiguous');
      columns.forEach((field,i) => { if (positions[i] >= 0) metaRows.set(field,values[i]); });
      continue;
    }
    if (declarationField(metaField)) { confirmDeclaration(metaField,values[1],target); continue; }
    if (!Object.hasOwn(metaLabels,metaField) || metaRows.has(metaField)) fail('source_read_plan_meta_ambiguous');
    metaRows.set(metaField,values[1]);
  }
  if (kind === 'legacy-meta') {
    for (const [field,value] of metaRows) records.push([metaLabels[field],value]);
  }
  if (!records.length) fail('source_read_plan_rows_missing');
  return {headers:fields,records};
}

async function readSource(source, kind, plan, target) {
  knownKind(kind);
  const sha256 = sourceReadDigest(source.bytes);
  if (source.sha256 !== undefined && source.sha256 !== sha256) fail('source_read_plan_source_changed');
  if (plan !== undefined) validateReadPlan(plan,{kind,sha256});
  const tables = await originalTables(source);
  const result = plan === undefined ? undefined : plannedRows(tables,plan,target);
  return {sha256,tables,result};
}

export async function inspectLegacySource(source,{kind,offset,limit,readPlan}={}) {
  const {sha256,tables,result} = await readSource(source,kind,readPlan);
  const layout = describeReadLayout(tables,{kind,sha256,offset,limit,classify:value => classify(value,kind)});
  const unreadableTables = tables.flatMap((table,i) => table.issue ? [{table:i+1,code:table.issue}] : []);
  return {...layout,...(unreadableTables.length && {unreadableTables}),...(result && {planValidated:true,dataRows:result.records.length})};
}

// 计划文件名固定其实际字节，计划内的摘要固定原件。预检和正式导入都按同一路径重开两份文件。
const pinned = /\.read-plan\.([a-f0-9]{64})\.json$/u;
const fileOptions = root => ({root,rejectLinks:true});
export async function pinLegacyReadPlan(sourcePath,planPath,{kind,root=process.env.FINANCE_SOURCE_ROOT}={}) {
  const options = fileOptions(root);
  const source = readLocalSource(sourcePath,5*1024*1024,options);
  const {bytes,plan,sha256} = readLocalPlan(planPath,{rejectLinks:true});
  const selectedKind = kind ?? plan?.kind;
  await readSource(source,selectedKind,plan);
  const path = resolve(sourcePath) + '.read-plan.' + sha256 + '.json';
  try { writeFileSync(path,bytes,{flag:'wx',mode:0o600}); }
  catch (error) { if (error.code !== 'EEXIST') fail('source_read_plan_pin_failed'); }
  if (readLocalPlan(path,options).sha256 !== sha256) fail('source_read_plan_changed');
  return {kind:selectedKind,sourceSha256:source.sha256,planSha256:sha256,planPath:path};
}

const csvLine = values => values.map(v => '"' + String(v ?? '').replaceAll('"','""') + '"').join(',');

// 按原列名或位置导入的 CSV 也须尊重额外印明的身份和单位，返回给既有导入器的正文仍是原字节解码值。
function checkLegacyCsv(text,slot,target) {
  const rows = parseCsv(text);
  if (!rows.length) return;
  const context = {target,hasAmounts:['openings','vouchers'].includes(slot)};
  if (slot === 'meta') {
    for (const row of rows) checkHeading(row,context);
    return;
  }
  const labels = rows[0];
  const declared = labels.flatMap((label,i) => declarationField(classify(label)) ? [[i,classify(label)]] : []);
  if (context.hasAmounts && labels.some(label => ['credit','debit'].includes(classify(label)) && hasUnsupportedMoneyUnit(label,'money')))
    fail('source_read_plan_unit_unsupported');
  for (const row of rows.slice(1)) {
    for (const [i,field] of declared) confirmDeclaration(field,row[i],target);
  }
}
export async function readLegacyPathTexts(args,{scope,root=process.env.FINANCE_SOURCE_ROOT}={}) {
  const texts = {...args.texts}, options = fileOptions(root);
  const target = {
    enterpriseKey:scope?.enterpriseKey ?? canonicalEnterpriseKey(args.source?.enterpriseKey ?? args.source?.enterprise_key ??
      args.enterprise?.enterpriseKey ?? args.enterprise?.enterprise_key),
    accountSetId:scope?.accountSetId ?? Number(args.accountSetId ?? args.account_set_id),
    bookName:String(args.meta?.name ?? '').trim(),
    enterpriseName:String(args.source?.enterpriseName ?? args.enterprise?.enterpriseName ?? '').trim(),
    openingPeriod:month(args.meta?.start_period),
  };
  for (const slot of slots) {
    const path = args.paths[slot];
    if (!path) continue;
    if (typeof path !== 'string') fail('source_read_plan_invalid');
    const match = pinned.exec(path);
    if (!match) {
      if (basename(path).toLowerCase().includes('.read-plan.') || extname(path).toLowerCase() === '.xlsx') fail('source_read_plan_pin_required');
      // 原有 CSV 字符串路径保持原编码及位置语义。
      texts[slot] = new TextDecoder(args.encoding || 'utf-8').decode(readFileSync(path));
      checkLegacyCsv(texts[slot],slot,target);
      continue;
    }
    if (args.payload !== undefined || args.files !== undefined || Object.hasOwn(args.texts ?? {},slot))
      fail('source_read_plan_input_conflict');
    const {plan,sha256} = readLocalPlan(path,options);
    if (sha256 !== match[1]) fail('source_read_plan_changed');
    const source = readLocalSource(path.slice(0,match.index),5*1024*1024,options);
    const {result} = await readSource(source,'legacy-'+slot,plan,target);
    texts[slot] = [result.headers,...result.records].map(csvLine).join('\n');
  }
  return texts;
}
