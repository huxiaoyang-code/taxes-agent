import { parseBankCsvRecords } from './bank-import.mjs';
import { bankField, projectStatementTables, scopedBankPlanHeader, statementFields } from './bank-statement-source.mjs';
import { mergedBoundaries, printCells } from './bank-statement-workbook-layout.mjs';
import { readBankXlsxRows } from './offline-invoice-xlsx.mjs';
import { describeReadLayout, readPlanColumns, readPlanError, readPlanRow } from './source-read-plan.mjs';
import { readSourceTableLayout } from './source-read-table.mjs';

const kind = 'bank-material';
const fields = ['date','amount','direction','refId','summary','balance','currency'];
const standard = {amountMode:'amount_direction', currency:'CNY', dateFormat:'YYYY-MM-DD', negativeAmount:'reject',
  directionLabels:{inflow:['收','收入','收款','入','入账','转入','存入','inflow','in','deposit'],
    outflow:['付','支出','付款','出','出账','转出','支取','outflow','out','withdrawal']}};

function sourceLayout(source, readPlan) {
  const layout = readSourceTableLayout(source,{kind,readPlan});
  if (source.extension === '.csv') {
    const table = layout.tables[0];
    return {...layout, issues:[], tables:[{sheet:'CSV', rows:table.rows.map(row =>
      ({...row,location:{...row.location,sheet:'CSV'}}))}]};
  }
  // 同一遍 XML 读取保留原值、类型、打印位置和各可见页的分组。选表只限定本次交易来源。
  const issues = [];
  const tables = layout.tables.map(table => {
    if (table.hidden || table.issue && !table.rows.length) return table;
    const bounds = mergedBoundaries(table.mergedRanges);
    const rows = table.rows.map(row => {
      const location = {sheet:table.sheet,row:row.rowNumber};
      for (const col of row.formulas) issues.push({code:'statement_excel_formula',location:{...location,column:col+1}});
      const numericColumns = row.types.flatMap((cell,i) => cell.type === 'n' && row.cells[i] ? [i] : []);
      const group = bounds.get(row.rowNumber);
      bounds.delete(row.rowNumber);
      return {...row,location,numericColumns,...group};
    });
    const metadata = table.metadata.map(item => ({cells:printCells(item.cells[0],table.sheet),
      location:{sheet:table.sheet,section:item.location.section}}));
    const emptyMergedRows = Array.from(bounds,([row,group]) => ({cells:[],location:{row,sheet:table.sheet},...group}));
    return {...table,rows,metadata,emptyMergedRows};
  });
  return {...layout,issues,tables};
}

function namedPositions(columns, cells, excel) {
  const result = {};
  for (const [field,label] of Object.entries(columns)) {
    const index = cells.indexOf(label);
    if (index < 0 || cells.lastIndexOf(label) !== index) throw readPlanError(excel ? 'xlsx_header_ambiguous' : 'mapped_column_missing');
    result[field] = index+1;
  }
  return result;
}

function csvRows(layout, header, scoped, positions) {
  const start = layout.tables[0].rows.indexOf(header);
  const parsed = parseBankCsvRecords({...layout.csvRecords,records:layout.csvRecords.records.slice(start)},{ignoreBlankRows:false});
  // 相同表头仅在其主体能逐列区分时并存。CSV 原始行、引号及各列的范围继续按原解析器核对。
  const safe = parsed.errors.every(issue => {
    if (issue.code !== 'csv_duplicate_header') return false;
    const roles = issue.columns.map(column => scoped.fieldRoles?.[column-1]);
    return roles.includes('other') && roles.some(role => role === 'own' || role === undefined);
  });
  if (!safe || parsed.errorsTruncated || !parsed.rows.length) throw readPlanError('csv_invalid_or_empty');
  return {...parsed,index:new Map(Object.entries(positions).map(([field,column]) => [field,column-1]))};
}

function rejectEvidence(issue, columns) {
  let code = 'bank_row_invalid';
  if (issue.code === 'statement_currency_or_unit_unsupported') {
    // 已声明的交易币种栏仍沿用银行行错误；封面、表头、金额单位或另一声明与整批范围冲突。
    if (issue.field !== 'currency' || !columns.currency) code = 'bank_owner_or_currency_mismatch';
  } else if (issue.code === 'statement_bank_account_unverified') code = 'bank_owner_or_currency_mismatch';
  else if (issue.code === 'statement_row_before_header') code = 'source_read_plan_skipped_data';
  else if (issue.code === 'statement_header_missing' || issue.code === 'statement_header_ambiguous') code = 'source_read_plan_field_conflict';
  else if (issue.code === 'statement_excel_formula') code = 'xlsx_formula_unsupported';
  else if (issue.field === 'date') code = 'date_invalid';
  const error = readPlanError(code), row = issue.location?.row;
  if (row) error.position = {row};
  throw error;
}

function resolveRows(source, layout, plan, settings, named) {
  const table = layout.tables[plan.table-1], excel = source.extension === '.xlsx';
  if (table?.issue) throw readPlanError(table.issue);
  if (!table) throw readPlanError(named && excel ? 'xlsx_sheet_missing' : 'source_read_plan_header_missing');
  const header = named ? table.rows.find(row => row.location.row === plan.headerRow) : readPlanRow(layout.tables,plan);
  if (!header) throw readPlanError(excel ? 'xlsx_header_missing' : 'csv_invalid_or_empty');
  const scoped = scopedBankPlanHeader(table,header);
  const cells = statementFields(scoped).map(value => excel ? value : value.trim());
  const columns = named ?? readPlanColumns(plan,cells,{fields,required:['date','amount','direction'],classify:bankField});
  const positions = named ? namedPositions(columns,cells,excel) : plan.columns;
  const parsed = excel ? readBankXlsxRows(table,{sheet:table.sheet,headerRow:plan.headerRow,columns},positions)
    : csvRows(layout,header,scoped,positions);
  const mapping = {...standard,...settings,columns};
  const visible = layout.tables.filter(item => !item.hidden);
  const unreadable = visible.find(item => item.issue && !item.rows.length);
  if (unreadable) throw readPlanError(unreadable.issue);
  const applicable = {tables:visible,issues:layout.issues};
  const projection = projectStatementTables(applicable,{sheet:table.sheet,headerRow:plan.headerRow,mapping});
  // 账前资料只有账户标识。原件印有本方号码时，由可核对实际登记号码的结单入口办理。
  if (projection.accountNumbers.length) throw readPlanError('bank_owner_or_currency_mismatch');
  if (projection.errors.length) rejectEvidence(projection.errors[0],columns);
  return {columns,parsed};
}

export function readMappedBankMaterial(source, settings) {
  const layout = sourceLayout(source);
  const table = source.extension === '.xlsx' ? layout.tables.findIndex(item => item.sheet === settings.sheet)+1 : 1;
  return resolveRows(source,layout,{table,headerRow:settings.headerRow ?? 1},settings,settings.columns);
}

export function readPlannedBankMaterial(source, readPlan, settings) {
  return resolveRows(source,sourceLayout(source,readPlan),readPlan,settings);
}

export function inspectBankMaterialSource(source,{readPlan,offset,limit}={}) {
  const layout = sourceLayout(source,readPlan);
  if (readPlan !== undefined) resolveRows(source,layout,readPlan);
  const unreadableTables = layout.tables.flatMap((table,i) => table.issue ? [{table:i+1,code:table.issue}] : []);
  return {...describeReadLayout(layout.tables,{kind,sha256:layout.sha256,classify:bankField,offset,limit}),
    ...(unreadableTables.length && {unreadableTables}), ...(readPlan !== undefined && {planValidated:true})};
}
