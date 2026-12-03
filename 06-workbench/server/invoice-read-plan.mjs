import { readInvoiceXlsx } from './offline-invoice-xlsx.mjs';
import { describeReadLayout, readPlanColumns, readPlanError, readPlanRow } from './source-read-plan.mjs';
import { readMappedSourceRows, readSourceTableLayout } from './source-read-table.mjs';

export const invoiceRequiredFields = ['number', 'date', 'sellerKey', 'buyerKey', 'net', 'tax', 'gross', 'status'];
export const invoiceOptionalFields = ['code', 'originalNumber', 'originalCode', 'originalSourceVersion'];
const invoiceFields = [...invoiceRequiredFields, ...invoiceOptionalFields];
const aliases = {
  number: ['invoiceNumber', '发票号码', '发票号', '数电发票号码', '电子发票号码', '票号'],
  code: ['invoiceCode', '发票代码'],
  date: ['invoiceDate', '开票日期', '开具日期', '日期'],
  sellerKey: ['seller', '销方识别号', '销售方识别号', '销方税号', '销售方税号', '销方纳税人识别号', '销售方纳税人识别号'],
  buyerKey: ['buyer', '购方识别号', '购买方识别号', '购方税号', '购买方税号', '购方纳税人识别号', '购买方纳税人识别号'],
  net: ['netAmount', '金额', '净额', '不含税金额', '未税金额', '合计金额', '不含税销售额'],
  tax: ['taxAmount', '税额', '合计税额', '增值税额', '销项税额', '进项税额'],
  gross: ['grossAmount', '价税合计', '含税金额', '价税合计金额', '价税合计(小写)'],
  status: ['invoiceStatus', '发票状态', '状态'],
  originalNumber: ['original', '原票号码', '原发票号码', '对应蓝字发票号码', '对应正数发票号码'],
  originalCode: ['原票代码', '原发票代码', '对应蓝字发票代码'],
  originalSourceVersion: ['version', '原来源版本', '原票来源版本'],
  sellerName: ['销售方名称', '销方名称', '销售方纳税人名称'], buyerName: ['购买方名称', '购方名称'], taxRate: ['税率', '征收率', '税率/征收率'],
  line: ['票内行序', '票内行号', '票内行', '发票行号', '票面行号'], product: ['货物或应税劳务名称', '商品名称', '品名', '货物名称'],
  spec: ['票面规格', '原票规格', '规格型号', '商品规格', '规格'], sku: ['商品编码', '存货编码'],
  unit: ['单位', '票面单位', '计量单位'], quantity: ['数量', '票面数量', '原票数量'], unitPrice: ['单价', '不含税单价', '票面单价'],
  direction: ['类型', '方向', '购销类型', '业务方向'], positive: ['是否正数发票'], invoiceType: ['发票票种', '票种'],
  taxCode: ['税收分类编码'], order: ['订单号', '订单编号'], remarks: ['备注'],
  blueDigitalNumber: ['被红冲蓝字数电发票号码'], blueNumber: ['被红冲蓝字发票号码'],
  stockTarget: ['库存行号', '目标行号', '库存工作表', '目标工作表'], deduction: ['有效抵扣税额', '勾选状态'],
};
// 只改本机对表头位置的解释，原件的行、列、格式、数值及其他工作表完整保留。
const deliveryLabels = {number:'发票号码', date:'开票日期', sellerKey:'销方识别号', buyerKey:'购方识别号', net:'金额',
  tax:'税额', gross:'价税合计', status:'发票状态', code:'发票代码', originalNumber:'对应正数发票号码', originalCode:'原票代码',
  originalSourceVersion:'原来源版本', sellerName:'销方名称', buyerName:'购方名称', line:'票内行号', product:'商品名称',
  sku:'商品编码', spec:'规格型号', unit:'单位', quantity:'数量', unitPrice:'单价', direction:'购销类型', positive:'是否正数发票',
  invoiceType:'发票票种', taxCode:'税收分类编码', taxRate:'税率', order:'订单号', remarks:'备注',
  blueDigitalNumber:'被红冲蓝字数电发票号码', blueNumber:'被红冲蓝字发票号码'};
const labelKey = label => label.normalize('NFKC').toLowerCase().replace(/\s+/gu, '').replace(/\((?:人民币)?元\)$/u, '');
const fieldsByLabel = new Map(Object.entries(aliases)
  .flatMap(([field, labels]) => [field, ...labels].map(label => [labelKey(label), field])));
const classify = value => typeof value === 'string' ? fieldsByLabel.get(labelKey(value)) : undefined;

// 表头以前只允许标题、空行或带有说明标签的值。不得从重复表头重新开始，跳过前一组票据。
const coverLabels = new Set(['单位名称', '企业名称', '编制单位', '纳税人名称', '纳税人识别号', '导出时间', '导出日期',
  '打印时间', '打印日期', '生成时间', '生成日期', '统计期间', '所属期', '所属期间', '查询期间', '账期', '制表人', '备注']);
const coverLabel = value => coverLabels.has(value.normalize('NFKC').replace(/[:\s]+$/u, ''));
function coverRow({cells}) {
  const printed = cells.map(value => String(value ?? '').trim()).filter(Boolean);
  if (!printed.length) return true;
  if (printed.length === 1) return /\p{L}/u.test(printed[0]) && !classify(printed[0]);
  for (let i = 0; i < printed.length;) {
    const label = printed[i].normalize('NFKC').split(':', 1)[0];
    if (!coverLabel(label)) return false;
    const inline = printed[i].normalize('NFKC').slice(label.length + 1).trim();
    if (!inline && i + 1 >= printed.length) return false;
    i += inline ? 1 : 2;
  }
  return true;
}

function locateInvoiceColumns(source, layout, plan, delivery = false) {
  const table = layout.tables[plan.table - 1];
  if (table?.issue) throw readPlanError(table.issue);
  const header = readPlanRow(layout.tables, plan);
  const position = table.rows.indexOf(header);
  if (table.rows.slice(0, position).some(row => !coverRow(row))) throw readPlanError('source_read_plan_skipped_data');
  const csv = source.extension === '.csv';
  const labels = csv ? header.cells.map(label => label.trim()) : header.cells;
  const lines = plan.kind === 'invoice-lines';
  const fields = lines ? Object.keys(deliveryLabels) : invoiceFields;
  const required = lines ? ['number', 'quantity', 'unit', 'net'] : invoiceRequiredFields;
  const columns = readPlanColumns(plan, labels, {fields, required, classify});
  // 相加不区分净额和税额，买卖双方也都是标识。每一组至少要有一列原表头支持其经济含义。
  for (const [left, right] of [['net', 'tax'], ['sellerKey', 'buyerKey'], ['sellerName', 'buyerName'], ['quantity', 'unitPrice'], ['quantity', 'line']]) {
    if (columns[left] && columns[right] && classify(columns[left]) !== left && classify(columns[right]) !== right)
      throw readPlanError('source_read_plan_field_unproved');
  }
  if (lines) {
    if (!columns.product && !columns.spec && !columns.sku || !columns.sellerName && !columns.sellerKey || !columns.buyerName && !columns.buyerKey)
      throw readPlanError('source_read_plan_columns_missing');
    if (!['sellerName','sellerKey','buyerName','buyerKey'].some(key => classify(columns[key]) === key))
      throw readPlanError('source_read_plan_field_unproved');
  }
  if (delivery) {
    const printed = labels.map(classify);
    if (printed.includes('stockTarget') || printed.includes('deduction') ||
        !lines && printed.some(field => ['line','quantity','unitPrice'].includes(field)))
      throw readPlanError('source_read_plan_field_conflict');
    const chosen = new Set(Object.values(plan.columns).map(column => column - 1));
    if (table.rows.slice(position).some(row => row.formulas?.some(column => chosen.has(column))))
      throw readPlanError('xlsx_formula_unsupported');
    if (!table.rows.slice(position+1).some(row => row.cells.some(cell => String(cell ?? '').trim())))
      throw readPlanError('source_read_plan_header_missing');
  }
  return {columns, header};
}

function resolveInvoicePlan(source, layout, plan) {
  const {columns} = locateInvoiceColumns(source, layout, plan);
  return {columns, parsed: readMappedSourceRows(source, layout, plan, columns, readInvoiceXlsx)};
}

// 只供本机材料适配器消费，角色、期间、价税、红字依据仍走原有逐票核验。
export function readPlannedInvoice(source, plan) {
  const layout = readSourceTableLayout(source, {kind: 'invoice', readPlan: plan});
  return resolveInvoicePlan(source, layout, plan);
}

export function readDeliveryInvoicePlan(source, plan) {
  const kind = plan?.kind;
  if (!['invoice','invoice-lines'].includes(kind)) throw readPlanError();
  const layout = readSourceTableLayout(source, {kind, readPlan: plan, delivery: true});
  const {header} = locateInvoiceColumns(source, layout, plan, true);
  const labels = [...header.cells];
  for (const [field, column] of Object.entries(plan.columns)) labels[column - 1] = deliveryLabels[field];
  return layout.tables.map((table, i) => ({name: table.sheet ?? '', date1904: table.date1904,
    ...(i + 1 === plan.table && {invoicePlan: plan}),
    rows: table.rows.map(row => ({...row, number: row.location.row, cells: row === header ? labels : row.cells}))}));
}

export function inspectInvoiceSource(source, {offset, limit, readPlan, kind = 'invoice'} = {}) {
  if (!['invoice','invoice-lines'].includes(kind)) throw readPlanError();
  const lines = kind === 'invoice-lines';
  const layout = readSourceTableLayout(source, {kind, readPlan, delivery: lines});
  if (readPlan !== undefined) {
    if (lines) locateInvoiceColumns(source, layout, readPlan, true);
    else resolveInvoicePlan(source, layout, readPlan);
  }
  const view = describeReadLayout(layout.tables, {kind, sha256: layout.sha256, classify, offset, limit});
  const unreadableTables = layout.tables.flatMap((table, i) => table.issue ? [{table: i + 1, code: table.issue}] : []);
  return {...view, ...(unreadableTables.length && {unreadableTables}), ...(readPlan !== undefined && {planValidated: true})};
}
