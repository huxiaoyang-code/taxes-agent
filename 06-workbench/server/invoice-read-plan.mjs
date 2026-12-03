import { readInvoiceXlsxRows } from './offline-invoice-xlsx.mjs';
import { describeReadLayout, hasUnsupportedMoneyUnit, readPlanColumns, readPlanError, readPlanRow } from './source-read-plan.mjs';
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
  net: ['netAmount', '金额', '净额', '不含税金额', '未税金额', '合计金额', '不含税销售额', '票面金额', '税前金额', '未税销售额', '金额(不含税)'],
  tax: ['taxAmount', '税额', '合计税额', '增值税额', '销项税额', '进项税额'],
  gross: ['grossAmount', '价税合计', '含税金额', '价税合计金额', '价税合计(小写)', '含税总额', '含税销售额', '含税总价', '金额(含税)'],
  status: ['invoiceStatus', '发票状态', '状态'],
  originalNumber: ['original', '原票号码', '原发票号码', '对应蓝字发票号码', '对应正数发票号码'],
  originalCode: ['原票代码', '原发票代码', '对应蓝字发票代码'],
  originalSourceVersion: ['version', '原来源版本', '原票来源版本'],
  sellerName: ['销售方名称', '销方名称', '销售方纳税人名称'], buyerName: ['购买方名称', '购方名称'], taxRate: ['税率', '征收率', '税率/征收率','增值税税率','适用税率','税率(%)','税率(百分比)'],
  line: ['票内行序', '票内行号', '票内行', '发票行号', '票面行号'], product: ['货物或应税劳务名称', '商品名称', '品名', '货物名称'],
  spec: ['票面规格', '原票规格', '规格型号', '商品规格', '规格'], sku: ['商品编码', '存货编码'],
  unit: ['单位', '票面单位', '计量单位', '商品单位', '数量单位'], quantity: ['数量', '票面数量', '原票数量', '商品数量'], unitPrice: ['单价', '不含税单价', '票面单价', '单价(不含税)'],
  direction: ['类型', '方向', '购销类型', '业务方向'], positive: ['是否正数发票'], invoiceType: ['发票票种', '票种'],
  taxCode: ['税收分类编码'], order: ['订单号', '订单编号'], remarks: ['备注'],
  blueDigitalNumber: ['被红冲蓝字数电发票号码'], blueNumber: ['被红冲蓝字发票号码'],
  stockTarget: ['库存行号', '目标行号', '库存工作表', '目标工作表'], deduction: ['有效抵扣税额', '勾选状态'],
  currency: ['币种','币别','货币','货币代码','本位币','记账本位币','结算币种','交易币种','currencyCode'],
  moneyUnit: ['金额单位','货币单位','金额计量单位','金额及单价单位','计价单位','税额单位','金额单位及币种'],
  priceUnit: ['单价单位','单价计量单位'],
  period: ['所属期','期间','所属期间','所属月份','税款所属期','开票期间','开票月份','会计期间','账期','统计期间','查询期间'],
  ownerKey: ['纳税人识别号','本方税号','本方纳税人识别号','企业识别号','企业税号','统一社会信用代码'],
  ownerName: ['单位名称','纳税人名称','企业名称','编制单位'],
  otherDate: ['导出日期','导出时间','打印日期','打印时间','生成日期','生成时间','认证日期','勾选日期','收票日期','入账日期','付款日期','收款日期','记账日期','制单日期','交货日期','到期日期'],
  otherAmount: ['含税单价','单价(含税)','折扣金额','折让金额','已付金额','抵扣金额','应付金额','应收金额','销售成本','成本金额','余额','税率金额'],
  otherParty: ['收款方税号','付款方税号','第三方税号','收款单位','付款单位','开户银行账号','销方开户行及账号','购方开户行及账号'],
};
// 只改本机对表头位置的解释，原件的行、列、格式、数值及其他工作表完整保留。
const deliveryLabels = {number:'发票号码', date:'开票日期', sellerKey:'销方识别号', buyerKey:'购方识别号', net:'金额',
  tax:'税额', gross:'价税合计', status:'发票状态', code:'发票代码', originalNumber:'对应正数发票号码', originalCode:'原票代码',
  originalSourceVersion:'原来源版本', sellerName:'销方名称', buyerName:'购方名称', line:'票内行号', product:'商品名称',
  sku:'商品编码', spec:'规格型号', unit:'单位', quantity:'数量', unitPrice:'单价', direction:'购销类型', positive:'是否正数发票',
  invoiceType:'发票票种', taxCode:'税收分类编码', taxRate:'税率', order:'订单号', remarks:'备注',
  blueDigitalNumber:'被红冲蓝字数电发票号码', blueNumber:'被红冲蓝字发票号码'};
const labelKey = label => label.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
  .replace(/[([](?:人民币元?|元|cny|rmb)(?:\/[\p{L}]+)?[)\]]$/u, '');
const fieldsByLabel = new Map(Object.entries(aliases)
  .flatMap(([field, labels]) => [field, ...labels].map(label => [labelKey(label), field])));
function classify(value) {
  if (typeof value !== 'string') return;
  const key = labelKey(value);
  const known = fieldsByLabel.get(key);
  if (known) return known;
  const party = /^(购[买货]?方|买[方家]|受票方|销[售货]?方|卖[方家]|开票方|供[应货]方|供应商)(名称|企业名称|单位名称|企业税号|税务登记号|识别号|税号|纳税识别号|纳税人识别号|统一社会信用代码)$/u.exec(key);
  if (party) return (/^(购|买|受)/u.test(party[1]) ? 'buyer' : 'seller') + (party[2].endsWith('名称') ? 'Name' : 'Key');
}

const moneyFields = ['net','tax','gross','unitPrice'];
const markedMoney = /金额|金額|税额|稅額|净额|含税|合计|单价|單價|amount|price/iu;
function printedInvoiceHeader(row) {
  const fields = row.cells.map(classify);
  if (fields.includes('stockTarget') || fields.includes('deduction')) return false;
  return (fields.includes('number') || fields.some(f => ['sellerKey','buyerKey','sellerName','buyerName'].includes(f))) &&
    (fields.some(f => moneyFields.includes(f)) || fields.includes('quantity'));
}
export const hasInvoiceTable = table => table.rows.some(printedInvoiceHeader);
const textValue = value => String(value ?? '').normalize('NFKC').trim();
const moneyCode = 'source_read_plan_unit_unsupported';
function sourceError(code, table, row, col) {
  const location = row?.location ?? {};
  const position = {table, ...(location.row || row?.number ? {row: location.row ?? row.number} : {}),
    ...(col !== undefined && {column: col + 1}), ...(location.section && {section: location.section})};
  throw Object.assign(readPlanError(code), {position});
}
function checkScopeValue(field, raw, scope, fail) {
  const value = textValue(raw);
  if (!value) return;
  if (field === 'priceUnit') {
    if (hasUnsupportedMoneyUnit(value.split('/')[0], 'unit')) fail(moneyCode);
    return;
  }
  if (field === 'moneyUnit' || field === 'currency') {
    if (hasUnsupportedMoneyUnit(value, field === 'currency' ? 'currency' : 'unit')) fail(moneyCode);
    return;
  }
  if (!scope) return;
  if (field === 'period' && scope.period) {
    for (const m of value.matchAll(/(?<!\d)((?:19|20)\d{2})[-/.年_]?([01]?\d)(?=$|月|[-/.日\s至到—~]|[0-3]\d(?:$|[^\d]))/gu)) {
      const month = m[1] + '-' + m[2].padStart(2, '0');
      if (month < scope.period.from || month > scope.period.to) fail('date_outside_scope');
    }
  }
  const ownerField = scope.role === 'sales' ? 'seller' : scope.role === 'purchase' ? 'buyer' : '';
  const expected = field === 'ownerKey' || ownerField && field === ownerField + 'Key' ? scope.ownerId :
    field === 'ownerName' || ownerField && field === ownerField + 'Name' ? scope.ownerName : undefined;
  if (expected && value !== textValue(expected)) fail('enterprise_mismatch');
}

const frontFields = ['currency','moneyUnit','priceUnit','unit','period','ownerKey','ownerName','buyerKey','sellerKey','buyerName','sellerName'];
function checkInvoiceFront(row, table, scope) {
  for (const [i, cell] of row.cells.entries()) {
    const value = textValue(cell);
    if (!value) continue;
    const fail = code => sourceError(code, table, row, i);
    if (hasUnsupportedMoneyUnit(value)) fail(moneyCode);
    for (const part of value.split(/[;,。\n]/u)) {
      const [key, ...tail] = part.split(/[:=]/u), field = classify(key.trim());
      if (!frontFields.includes(field)) continue;
      const inline = tail.join(':').trim();
      const at = inline ? i : row.cells.findIndex((v, col) => col > i && (textValue(v) || row.formulas?.includes(col)));
      if (at < 0) continue;
      const failValue = code => sourceError(code, table, row, at);
      if (row.formulas?.includes(at) || row.formulas?.includes(i)) failValue('xlsx_formula_unsupported');
      const declared = inline || row.cells[at];
      if (field === 'unit') {
        if (hasUnsupportedMoneyUnit(declared, 'money')) failValue(moneyCode);
      } else checkScopeValue(field, declared, scope, failValue);
    }
  }
}

// 仅当原格足以逐票识别整张附表时，才可判断其为独立的一组票据。
// 同一销方的票号仍需区分发票代码，购销方或标识不全的附表继续参加原票核验。
function tableInvoiceIds(table, plan) {
  if (!table || table.issue) return;
  const ids = new Map();
  let cols;
  for (const row of table.rows) {
    const selectedHeader = plan && (row.location?.row ?? row.number) === plan.headerRow;
    if (selectedHeader || printedInvoiceHeader(row)) {
      const fields = row.cells.map(classify);
      cols = Object.fromEntries(['number','code','sellerKey','buyerKey'].map(field =>
        [field,selectedHeader && plan.columns[field] ? plan.columns[field]-1 : fields.indexOf(field)]));
      if (cols.number < 0 || cols.sellerKey < 0 || cols.buyerKey < 0) return;
    } else if (cols && row.cells.some(value => textValue(value))) {
      const value = field => textValue(row.cells[cols[field]]);
      if (row.formulas?.some(i => Object.values(cols).includes(i)) || !/^\d+$/u.test(value('number')) ||
          !value('sellerKey') || !value('buyerKey')) return;
      const key = JSON.stringify([value('sellerKey'),value('number')]);
      if (!ids.has(key)) ids.set(key,new Set());
      ids.get(key).add(value('code'));
    }
  }
  return ids.size ? ids : undefined;
}
const workbookNotice = /全册|整册|本册|本工作簿|全工作簿|所有工作表|全部工作表/u;
function disjointInvoices(selected,other) {
  for (const [key,codes] of other) {
    const matches = selected.get(key);
    if (matches && (matches.has('') || codes.has('') || [...codes].some(code => matches.has(code)))) return false;
  }
  return true;
}

// 原册封面、适用票表的抬头、逐行币别及数字格式都是原件证据。坐标只补充陌生列的用途。
function checkInvoiceFacts(tables, plan, scope) {
  const selectedIndex = plan?.table - 1;
  const selectedIds = plan && tables.length > 1 ? tableInvoiceIds(tables[selectedIndex],plan) : undefined;
  for (const [tableIndex, table] of tables.entries()) {
    if (table.hidden) {
      if (tableIndex === selectedIndex) throw readPlanError('xlsx_structure_unsupported');
      continue;
    }
    const title = table.sheet ?? table.name ?? '';
    const selected = tableIndex === selectedIndex;
    const forms = new Set(table.rows.filter(row => printedInvoiceHeader(row) || selected &&
      (row.location?.row ?? row.number) === plan.headerRow));
    const coverSheet = /封面|说明|表头|首页|扉页|cover/i.test(title) || !forms.size &&
      table.rows.every(row => row.cells.filter(cell => textValue(cell)).length <= 2 || coverRow(row));
    const number = tableIndex + 1;
    if (table.issue && (selected || !table.rows.length && /封面|说明|封页|发票|票头|票行|[进销]项|cover/iu.test(title))) throw readPlanError(table.issue);
    const otherIds = !selected && !coverSheet && selectedIds ? tableInvoiceIds(table) : undefined;
    const separateInvoices = otherIds && disjointInvoices(selectedIds,otherIds);
    if (!selected && !coverSheet && (!forms.size || separateInvoices)) {
      if (workbookNotice.test(title) && hasUnsupportedMoneyUnit(title)) sourceError(moneyCode,number);
      for (const row of [...(table.metadata ?? []), ...table.rows]) {
        if (row.cells.some(v => workbookNotice.test(textValue(v))))
          checkInvoiceFront(row, number, scope);
      }
      continue;
    }
    const relevantScope = scope;
    if (hasUnsupportedMoneyUnit(title) || hasUnsupportedMoneyUnit(title, 'money') && /发票|票据|销项|进项/u.test(title))
      sourceError(moneyCode, number);
    for (const row of table.metadata ?? []) checkInvoiceFront(row, number, relevantScope);
    let fields;
    for (const row of table.rows) {
      if (forms.has(row)) {
        fields = row.cells.map(classify);
        for (const [col, raw] of row.cells.entries()) {
          if (hasUnsupportedMoneyUnit(raw) || markedMoney.test(textValue(raw)) && hasUnsupportedMoneyUnit(raw, 'money'))
            sourceError(moneyCode, number, row, col);
        }
        if (selected && (row.location?.row ?? row.number) === plan.headerRow) {
          for (const [key, col] of Object.entries(plan.columns)) {
            if (!fields[col-1]) fields[col-1] = key;
          }
        }
        const formula = row.formulas?.find(col => fields[col]);
        if (formula !== undefined) sourceError('xlsx_formula_unsupported', number, row, formula);
        const headerNumber = row.location?.row ?? row.number;
        const merge = table.mergedRanges?.find(([,bottom,left,right]) =>
          bottom >= headerNumber && fields.slice(left,right+1).some(field => field));
        if (merge) sourceError('xlsx_structure_unsupported', number, row, merge[2]);
        continue;
      }
      if (!fields) { checkInvoiceFront(row, number, relevantScope); continue; }
      for (const [col, field] of fields.entries()) {
        if (!field) continue;
        const fail = code => sourceError(code, number, row, col);
        if (row.formulas?.includes(col)) fail('xlsx_formula_unsupported');
        if (moneyFields.includes(field)) {
          const format = row.cellFormats?.[col];
          if (format === 9 || format === 10) fail('xlsx_numeric_format_unsupported');
          if (hasUnsupportedMoneyUnit(row.cells[col], 'money') || typeof format === 'string' &&
              hasUnsupportedMoneyUnit(format.replace(/\[\$(?:[¥￥]|CNY|RMB)?-[^\]]+\]/giu,''), 'money')) fail(moneyCode);
        } else if (field === 'unit' && !fields.includes('quantity')) {
          if (hasUnsupportedMoneyUnit(row.cells[col], 'money')) fail(moneyCode);
        } else if (['currency','moneyUnit','priceUnit','period','ownerKey','ownerName'].includes(field)) {
          checkScopeValue(field, row.cells[col], relevantScope, fail);
        } else if (plan && !selected && field === 'date') {
          checkScopeValue('period', row.cells[col], relevantScope, fail);
        }
      }
    }
  }
}

// 表头以前只允许标题、空行或带有说明标签的值。不得从重复表头重新开始，跳过前一组票据。
const coverLabels = new Set(['单位名称', '企业名称', '编制单位', '纳税人名称', '纳税人识别号', '导出时间', '导出日期',
  '打印时间', '打印日期', '生成时间', '生成日期', '统计期间', '所属期', '所属期间', '查询期间', '账期', '制表人', '备注']);
const coverLabel = value => coverLabels.has(value.normalize('NFKC').replace(/[:\s]+$/u, '')) ||
  frontFields.includes(classify(value));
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

function locateInvoiceColumns(source, layout, plan, delivery = false, scope) {
  checkInvoiceFacts(layout.tables, plan, scope);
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

function resolveInvoicePlan(source, layout, plan, scope) {
  const {columns} = locateInvoiceColumns(source, layout, plan, false, scope);
  return {columns, parsed: readMappedSourceRows(source, layout, plan, columns,
    (_bytes, mapping) => readInvoiceXlsxRows(layout.tables[plan.table-1], mapping))};
}

// 只供本机材料适配器消费，角色、期间、价税、红字依据仍走原有逐票核验。
export function readPlannedInvoice(source, plan, scope) {
  const layout = readSourceTableLayout(source, {kind: 'invoice', readPlan: plan});
  return resolveInvoicePlan(source, layout, plan, scope);
}

// 旧材料合同按原标签取数，已印明的列义以及表外声明同样必须与这次用途相符。
export function readNamedInvoice(source, mapping, scope, csvParsed) {
  const tables = csvParsed ? [{rows: [{cells: csvParsed.headers, location: {row: 1}},
    ...csvParsed.rows.map(row => ({cells: row.cells, location: {row: row.lineNumber}}))]}] :
    readSourceTableLayout(source, {kind: 'invoice'}).tables;
  const tableIndex = csvParsed ? 0 : tables.findIndex(table => table.sheet === mapping.sheet);
  if (tableIndex < 0) throw readPlanError('xlsx_sheet_missing');
  const table = tables[tableIndex];
  if (table.issue) throw readPlanError(table.issue);
  const headerRow = mapping.headerRow ?? 1;
  const header = table.rows.find(row => row.location.row === headerRow);
  if (!header) throw readPlanError('xlsx_header_missing');
  if (table.rows.slice(0,table.rows.indexOf(header)).some(printedInvoiceHeader)) throw readPlanError('source_read_plan_skipped_data');
  const columns = {};
  for (const [field, label] of Object.entries(mapping.columns)) {
    const index = header.cells.indexOf(label), printed = classify(label);
    if (index < 0) throw readPlanError(csvParsed ? 'mapped_column_missing' : 'xlsx_header_ambiguous');
    if (printed && printed !== field) throw readPlanError('source_read_plan_field_conflict');
    columns[field] = index + 1;
  }
  for (const [col, label] of header.cells.entries()) {
    const field = classify(label);
    if (invoiceFields.includes(field) && columns[field] !== col+1) throw readPlanError('source_read_plan_field_conflict');
  }
  checkInvoiceFacts(tables, {table: tableIndex+1, headerRow, columns}, scope);
  return csvParsed ?? readInvoiceXlsxRows(table, mapping);
}

function deliveryHeaders(row) {
  if (!printedInvoiceHeader(row)) return row;
  return {...row, cells: row.cells.map(label => deliveryLabels[classify(label)] ?? label)};
}

export function readNamedDeliveryInvoices(sheets, scope) {
  checkInvoiceFacts(sheets, undefined, scope);
  return sheets.filter(sheet => !sheet.hidden).map(sheet => ({...sheet, rows: sheet.rows.map(deliveryHeaders)}));
}

export function readDeliveryInvoicePlan(source, plan, scope) {
  const kind = plan?.kind;
  if (!['invoice','invoice-lines'].includes(kind)) throw readPlanError();
  const layout = readSourceTableLayout(source, {kind, readPlan: plan, delivery: true});
  const {header} = locateInvoiceColumns(source, layout, plan, true, scope);
  const labels = header.cells.map(label => deliveryLabels[classify(label)] ?? label);
  for (const [field, column] of Object.entries(plan.columns)) labels[column - 1] = deliveryLabels[field];
  return layout.tables.map((table, i) => ({name: table.sheet ?? '', date1904: table.date1904, hidden: table.hidden,
    ...(i + 1 === plan.table && {invoicePlan: plan}),
    rows: table.rows.map(row => ({...row, number: row.location.row, cells: row === header ? labels : deliveryHeaders(row).cells}))})).filter(sheet => !sheet.hidden);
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
