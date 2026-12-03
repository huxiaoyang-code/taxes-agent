import { statementColumnKind } from './bank-import.mjs';
import { statementAccountDeclarations, statementAccountRole } from './bank-statement-account.mjs';
import { isStatementUnitLabel, statementScaleNote, statementTitleUnit } from './bank-statement-units.mjs';
import { readBankXlsx } from './offline-invoice-xlsx.mjs';
import { describeReadLayout, readPlanColumns, readPlanError, readPlanRow } from './source-read-plan.mjs';
import { readSourceTableLayout, readMappedSourceRows } from './source-read-table.mjs';

const kind = 'bank-material';
const fields = ['date','amount','direction','refId','summary','balance','currency'];
function classify(value) {
  const role = statementColumnKind(value);
  if (role) return role;
  if (statementAccountRole(value)) return 'account-field';
  if (isStatementUnitLabel(value)) return 'unit-field';
}

// 离线资料只声明企业和银行账户标识。印有本方号码或独立单位栏的结单要经能核对银行登记的原件入口。
function resolveRows(source, layout, plan) {
  const table = layout.tables[plan.table-1];
  if (table?.issue) throw readPlanError(table.issue);
  const header = readPlanRow(layout.tables,plan);
  for (const row of table.rows.slice(0,table.rows.indexOf(header))) {
    const cells = row.cells.filter(value=>String(value ?? '').trim());
    if (!cells.length) continue;
    if (cells.length !== 1 || !/\p{L}/u.test(cells[0]) || /\d|[:=：]/u.test(cells[0]) || classify(cells[0]) ||
        statementAccountDeclarations(cells[0]).length || statementScaleNote(cells[0]) === 'unsupported' ||
        statementTitleUnit(cells[0]) === 'unsupported') throw readPlanError('source_read_plan_skipped_data');
  }
  const labels = header.cells.map(value=>source.extension === '.csv' ? value.trim() : value);
  if (labels.some(label=>classify(label) === 'account-field' || classify(label) === 'unit-field'))
    throw readPlanError('bank_owner_or_currency_mismatch');
  const columns = readPlanColumns(plan,labels,{fields,required:['date','amount','direction'],classify});
  for (const name of ['amount','balance']) {
    const label = columns[name];
    if (!label || statementColumnKind(label) === name) continue;
    if (/[()（）\[\]【】/:：]/u.test(label) || statementScaleNote(label) === 'unsupported' ||
        (name === 'amount' && statementColumnKind(columns.balance) !== 'balance') ||
        (name === 'balance' && statementColumnKind(columns.amount) !== 'amount'))
      throw readPlanError('source_read_plan_field_unproved');
  }
  return {columns, parsed:readMappedSourceRows(source,layout,plan,columns,readBankXlsx)};
}

export function readPlannedBankMaterial(source,readPlan) {
  const layout = readSourceTableLayout(source,{kind,readPlan});
  return resolveRows(source,layout,readPlan);
}

export function inspectBankMaterialSource(source,{readPlan,offset,limit}={}) {
  const layout = readSourceTableLayout(source,{kind,readPlan});
  if (readPlan !== undefined) resolveRows(source,layout,readPlan);
  const unreadableTables = layout.tables.flatMap((table,i)=>table.issue ? [{table:i+1,code:table.issue}] : []);
  return {...describeReadLayout(layout.tables,{kind,sha256:layout.sha256,classify,offset,limit}),
    ...(unreadableTables.length && {unreadableTables}), ...(readPlan !== undefined && {planValidated:true})};
}
