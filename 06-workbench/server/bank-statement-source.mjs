// 把操作者选定的本机原件转换为银行组件已有的逐行输入。原文件的字节摘要和位置另外保留。
import { createHash } from 'node:crypto';
import { openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { extname } from 'node:path';
import { BANK_CSV_LIMITS, formatCents, normalizeBankRow, normalizeMapping, parseDateByFormat } from './bank-import.mjs';
import { readBankExcelTables } from './bank-statement-excel.mjs';
import { readBankVisualTables } from './bank-statement-visual.mjs';
import { statementAccountDigest } from './bank-statement-account.mjs';

const excelTypes = new Set(['.xlsx', '.xls']);
const visualTypes = new Set(['.pdf', '.png', '.jpg', '.jpeg']);
const maxOriginalBytes = 24 * 1024 * 1024;

export function statementError(code, message, details) {
  return Object.assign(new Error(message), { code, details });
}

export function readStatementBytes(path) {
  const extension = extname(path).toLowerCase();
  if (!excelTypes.has(extension) && !visualTypes.has(extension)) {
    throw statementError('statement_format_unsupported', '请选择 PDF、Excel、PNG 或 JPEG 银行流水原件。');
  }
  let fd;
  try {
    fd = openSync(path, 'r');
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > maxOriginalBytes) {
      throw statementError('statement_file_size_invalid', '原件必须是非空普通文件，最大 24 MiB。');
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw statementError('statement_file_changed', '读取期间原件改变，请重新预检。');
      offset += count;
    }
    if (fstatSync(fd).size !== bytes.length) throw statementError('statement_file_changed', '读取期间原件改变，请重新预检。');
    return { bytes, extension, sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR'].includes(error.code)) {
      throw statementError('statement_file_unavailable', '原件不存在或无法打开，请核对所选文件。');
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const labels = {
  date: ['交易日期','交易时间','记账日期','记账时间','入账日期','日期','交易日','date','transaction date','posting date'],
  debit: ['收入','收入金额','收入发生额','存入','存入金额','收款金额','inflow','deposit','deposits','money in'],
  credit: ['支出','支出金额','支出发生额','支取','支取金额','取出金额','付款金额','outflow','withdrawal','withdrawals','money out'],
  amount: ['交易金额','发生金额','发生额','金额','amount','transaction amount'],
  signed: ['交易金额(收入为正支出为负)','金额(收入为正支出为负)','signed amount'],
  direction: ['收付','收付标志','收支','收支标志','收支方向','收付方向','交易方向','借贷标志','借贷标识','借贷方向','方向','direction'],
  summary: ['摘要','交易摘要','用途','备注','summary','description','narrative'],
  refId: ['流水号','交易流水号','银行流水号','交易序号','交易参考号','reference','reference number','transaction id','ref','refid'],
  balance: ['余额','账户余额','交易后余额','账户交易后余额','balance','running balance'],
  currency: ['币种','币别','货币','交易币种','币种代码','货币代码','currency','currency code','ccy'],
};
const standardHeading = value => String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, '').replace(/[(](?:人民币元|人民币|元|cny)[)]$/u, '');
const knownHeadings = new Map(Object.entries(labels).flatMap(([key, values]) => values.map(value => [standardHeading(value), key])));
const directions = { inflow: ['收','收入','收款','入','入账','转入','存入','inflow','in','deposit'], outflow: ['付','支出','付款','出','出账','转出','支取','outflow','out','withdrawal'] };

function layoutFor(cells, manual) {
  const indices = new Map();
  if (manual) {
    for (const [key, title] of Object.entries(manual.columns)) {
      const found = cells.flatMap((v, i) => String(v ?? '').trim() === title ? [i] : []);
      if (!found.length) return null;
      if (found.length > 1) return { problem:'statement_header_ambiguous' };
      indices.set(key, found[0]);
    }
    return { indices, mapping:manual };
  }
  let ambiguous = false;
  for (const [i, cell] of cells.entries()) {
    const key = knownHeadings.get(standardHeading(cell));
    if (!key) continue;
    if (indices.has(key)) ambiguous = true;
    indices.set(key, i);
  }
  if (!indices.has('date') || !['amount','signed','debit','credit'].some(k => indices.has(k))) return null;
  const split = indices.has('debit') && indices.has('credit');
  const directed = indices.has('amount') && indices.has('direction');
  const signed = indices.has('signed');
  if (ambiguous || Number(split) + Number(directed) + Number(signed) !== 1 ||
      (split && (indices.has('amount') || indices.has('direction') || indices.has('signed'))) ||
      (!split && (indices.has('debit') || indices.has('credit'))) ||
      (signed && (indices.has('amount') || indices.has('direction')))) {
    return { problem:'statement_header_ambiguous' };
  }
  if (signed) {
    indices.set('amount', indices.get('signed'));
    indices.delete('signed');
    indices.set('direction', cells.length);
  }
  const columns = Object.fromEntries([...indices.keys()].map(key => [key, key]));
  const mapping = normalizeMapping({
    columns, currency:'CNY', amountMode: split ? 'debit_credit' : 'amount_direction',
    directionLabels: directions, negativeAmount:signed ? 'reverse_direction' : 'reject',
    thousandsSeparator:',', allowCurrencySymbol:true,
  });
  return mapping.ok ? { indices, mapping:mapping.mapping, signed } : { problem:'statement_header_ambiguous' };
}

function normalizedDate(value) {
  const text = String(value ?? '').normalize('NFKC').trim();
  const match = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/.exec(text);
  if (match) return [match[1], match[2].padStart(2,'0'), match[3].padStart(2,'0')].join('-');
  return parseDateByFormat(text, 'YYYYMMDD').date ?? text;
}

function looksLikeTransaction(cells) {
  const dateAt = cells.findIndex(value => /^\d{4}-\d{2}-\d{2}$/.test(normalizedDate(value)));
  return dateAt !== -1 && cells.some((value, i) => i !== dateAt &&
    /^[-+]?(?:[\d,]+)(?:\.\d{1,2})?$/.test(String(value ?? '').trim()));
}

const unitHeading = /^(?:金额单位|货币单位|金额币种|单位|币种(?:代码)?|币别|(?:amount\s+)?unit|currency(?:\s+code)?)$/iu;
const yuanUnit = /^(?:元|(?:人民币|CNY|RMB)(?:元)?|yuan)$/iu;
const foreignOrScaled = /^(?:(?:人民币|CNY|RMB)?[十百千万亿]+元|外币|美元|美金|欧元|港[元币]|日[元圆]|英镑|[$€£₩₹])$/iu;
const foreignCurrencyCodes = new Set(Intl.supportedValuesOf('currency').filter(code => code !== 'CNY'));
const unitText = value => String(value ?? '').normalize('NFKC').trim();
const isUnitHeading = value => unitHeading.test(value) || knownHeadings.get(standardHeading(value)) === 'currency';

function joinUnitParts(value) {
  // 保留币种后注明的实际单位，例如「人民币（万元）」不能在左括号处截成「人民币」。
  return value.replace(/(人民币|CNY|RMB|元)\s*\(\s*([^()]+?)\s*\)/giu, '$1$2')
    .replace(/(人民币|CNY|RMB)\s+((?:百万元|千万元|万元|千元|亿元|元|角|分))/giu, '$1$2');
}

// 只认本方标记。流水的对方账号可能每行都不同，不能拿它核对本方账库。
const ownAccountLabel = /(?:(?:本方|本户|本单位|己方)?(?:银行|结算)?(?:账号|帐号|账户(?:号(?:码)?)?)|银行卡号|卡号|bank\s+account(?:\s*(?:number|no\.?))?|account\s*(?:number|no\.?|#))/iu;
const ownAccountHeading = new RegExp('^(?:' + ownAccountLabel.source + ')$', 'iu');
const ownAccountDeclaration = new RegExp('(?:^|[\\s(,;、])(?:' + ownAccountLabel.source + ')(?:\\s*[:=#为是(]\\s*|\\s+|(?=[0-9*]))(.+?)(?=$|[,;)、]|\\s+[^\\d\\s-]+[:=])', 'giu');
const counterpartyPrefix = /(?:对方|对手|收款人|付款人|counterparty|beneficiary|payee|payer|recipient|sender)(?:\s+bank)?\s*$/iu;

function observeAccount(value, numeric, location, accounts, errors) {
  const digest = numeric ? null : statementAccountDigest(value);
  if (!digest) {
    errors.push({code:'statement_bank_account_unverified', location});
  } else if (!accounts.has(digest)) {
    accounts.set(digest, {digest, location});
  }
}

function headerAccounts(row, isTableHeader, accounts, errors) {
  for (const [i, original] of row.cells.entries()) {
    const value = unitText(original);
    for (const match of value.matchAll(ownAccountDeclaration)) {
      if (!counterpartyPrefix.test(value.slice(0, match.index))) observeAccount(match[1], false, row.location, accounts, errors);
    }
    if (!isTableHeader && ownAccountHeading.test(value.replace(/[:=]$/u, '').trim())) {
      observeAccount(row.cells[i+1], row.numericColumns?.includes(i+1), row.location, accounts, errors);
    }
  }
}

function incompatibleUnit(cells, header = false) {
  const values = cells.map(value => joinUnitParts(unitText(value)));
  // 单位可能印在标题括号里，也可能单列在页眉。表头的「币种」列名不能把旁边的「余额」误作币种。
  for (const [i, value] of values.entries()) {
    if (isUnitHeading(value.replace(/[:=]$/u, '').trim())) {
      if (!header && !yuanUnit.test(values[i + 1] ?? '')) return true;
      continue;
    }
    // 标题中的独立标记（例如「交易明细（万元）」）与单列声明具有相同效力。
    const parts = value.split(/[\s()[\]{}:,;、|/·—–-]+/u);
    if (parts.some(part => foreignOrScaled.test(part) || foreignCurrencyCodes.has(part))) return true;
    const declarations = value.matchAll(/(?:金额单位|货币(?:单位|代码)?|金额币种|(?:交易)?币种(?:代码)?|币别|(?:^|[\s(,;、])单位|\bcurrency(?:\s+code)?|\bccy|\b(?:amount\s+)?units?)(?:\s*[:=为是]\s*|\s+|(?=人民币|[十百千万亿元角分]|[A-Z]{3}\b))[(\[]*\s*([^\s()[\],;、]+)/giu);
    for (const [, declared] of declarations) if (!yuanUnit.test(declared)) return true;
  }
  return false;
}

function incompatibleAmountHeading(cells, indices) {
  if (!indices) return false;
  return ['debit','credit','amount','balance'].some(field => {
    const label = unitText(cells[indices.get(field)]);
    return /[百千万亿]元|外币|美元|美金|欧元|港[元币]|日[元圆]|英镑|\b(?:USD|EUR|HKD|JPY|GBP)\b|[$€£]|[(/\[]\s*[分角]\s*[)\]]?$/iu.test(label);
  });
}

const canonicalHeaders = ['date','direction','amount','refId','summary','balance','currency'];
const canonicalMapping = {
  columns:Object.fromEntries(canonicalHeaders.map(key => [key,key])), amountMode:'amount_direction',
  directionLabels:{ inflow:['inflow'], outflow:['outflow'] }, currency:'CNY', dateFormat:'YYYY-MM-DD',
};
const csvLine = cells => cells.map(v => '"' + String(v ?? '').replaceAll('"','""') + '"').join(',');
const canonicalLine = row => csvLine([row.date, row.direction, formatCents(row.amountCents), row.refId, row.summary,
  row.balanceCents === null ? '' : formatCents(row.balanceCents), row.currency]);

const amountKey = (location, field) => [location.page,location.line,field].join('/');
function checkOcrAmounts(cells, indices, location, verified, errors) {
  if (!location.ocr) return location;
  const checked = [];
  for (const field of ['debit','credit','amount','balance']) {
    const index = indices.get(field);
    if (index === undefined) continue;
    const text = String(cells[index] ?? '').trim().replace(/^(?:CNY|RMB|CN¥|￥|¥)\s*/i,'');
    // 9327 和被 OCR 分开的「93 27」都可能漏读了 93.27 的点，须回原图确认。
    const integerOrTenths = /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d?)?$/.test(text);
    const splitDigits = /^[+-]?\d+(?: +\d+)+(?:\.\d*)?$/.test(text);
    if (text.length > 32 || !(integerOrTenths || splitDigits)) continue;
    const observed = text;
    if (field !== 'balance' && !/[1-9]/.test(observed)) continue;
    const value = verified.get(amountKey(location,field));
    if (value === undefined) {
      errors.push({code:'statement_ocr_amount_review', location, field, observed});
    } else {
      if (!/^[+-]?\d{1,12}\.\d{2}$/.test(value)) throw statementError('statement_amount_invalid','请按原件以元输入金额并保留两位小数。');
      cells[index] = value;
      checked.push({field, observed, confirmed:value});
    }
  }
  return checked.length ? {...location, verifiedAmounts:checked} : location;
}

/** 仅跳过明确标为页码或合计的非交易行。其他无法解释的行进入预检错误。 */
function isFooter(cells) {
  const values = cells.map(v => String(v ?? '').trim()).filter(Boolean);
  if (!values.length) return true;
  if (values.length === 1 && /^(?:第\s*\d+\s*页(?:\s*[/共]\s*\d+\s*页?)?|page\s+\d+(?:\s*(?:of|\/)\s*\d+)?)$/i.test(values[0])) return true;
  return /^(?:本页合计|本期合计|合计|小计|总计|total|subtotal)[:：]?$/i.test(values[0]) &&
    values.slice(1).every(v => /^[-+¥￥,.\d ]+$/.test(v));
}

export function projectStatementTables({ tables, issues = [] }, { period, mapping, sheet, headerRow } = {}, verified = new Map()) {
  const locations = [], lines = [csvLine(canonicalHeaders)];
  const accounts = new Map();
  let manual;
  if (mapping !== undefined) {
    const checked = normalizeMapping(mapping);
    if (!checked.ok) throw statementError('statement_mapping_invalid', '请检查银行列映射。', checked.errors);
    manual = checked.mapping;
  }
  const annotated = tables.map(t => {
    const headers = new Map();
    t.rows.forEach((row, i) => {
      if (headerRow !== undefined && row.location.row !== headerRow) return;
      const layout = layoutFor(row.cells, manual);
      if (layout) {
        layout.unitColumns = row.cells.flatMap((cell, index) => isUnitHeading(unitText(cell)) ? [index] : []);
        layout.accountColumns = row.cells.flatMap((cell, index) => ownAccountHeading.test(unitText(cell)) ? [index] : []);
        layout.directionColumns = row.cells.flatMap((cell, index) => knownHeadings.get(standardHeading(cell)) === 'direction' ? [index] : []);
        headers.set(i, layout);
      }
    });
    return { ...t, headers };
  });
  const selected = sheet === undefined ? annotated : annotated.filter(t => t.sheet === sheet);
  if (sheet !== undefined && !selected.length) throw statementError('statement_sheet_missing', '找不到指定的银行工作表。');
  const sheets = selected.filter(t => t.sheet !== undefined && t.headers.size);
  const possibleDetail = t => t.sheet !== undefined &&
    (t.headers.size || t.rows.some(row => looksLikeTransaction(row.cells)) ||
      (issues.some(issue => issue.location?.sheet === t.sheet) &&
       t.rows.some(row => row.cells.some(v => /^\d{4}-\d{2}-\d{2}$/.test(normalizedDate(v))))));
  const possibleSheets = selected.filter(possibleDetail);
  if (possibleSheets.length > 1) throw statementError('statement_sheet_ambiguous', '多个工作表可能含有银行流水，请用 --sheet 选择。', { sheets:possibleSheets.map(t => t.sheet) });
  const activeTables = sheets.length ? sheets : selected;
  const activeNames = new Set(activeTables.map(t => t.sheet));
  const errors = issues.filter(issue => issue.location?.sheet === undefined || activeNames.has(issue.location.sheet));
  function inspectMetadata(row) {
    headerAccounts(row, false, accounts, errors);
    if (!incompatibleUnit(row.cells)) return false;
    errors.push({code:'statement_currency_or_unit_unsupported', location:row.location});
    return true;
  }
  let coverUnitInvalid = false;
  // 选明细表只限定交易来源。没有交易的首页、说明页仍可声明整份结单的本方账号和单位。
  for (const table of annotated) {
    if (table.sheet === undefined || activeNames.has(table.sheet) || table.headers.size) continue;
    for (const row of [...(table.metadata ?? []), ...table.rows]) if (inspectMetadata(row)) coverUnitInvalid = true;
  }
  for (const table of activeTables) {
    let layout;
    let titleUnitInvalid = coverUnitInvalid;
    let headerUnitInvalid = false;
    for (const row of table.metadata ?? []) if (inspectMetadata(row)) titleUnitInvalid = true;
    if (!table.headers.size) {
      errors.push({ code:'statement_header_missing', location:table.sheet !== undefined ? {sheet:table.sheet} : {page:table.page} });
      continue;
    }
    for (const [i, row] of table.rows.entries()) {
      if (table.headers.has(i)) {
        layout = table.headers.get(i);
        headerAccounts(row, true, accounts, errors);
        if (layout.problem) errors.push({ code:layout.problem, location:row.location });
        headerUnitInvalid = incompatibleUnit(row.cells, true) || incompatibleAmountHeading(row.cells, layout.indices);
        if (headerUnitInvalid) errors.push({code:'statement_currency_or_unit_unsupported', location:row.location});
        continue;
      }
      if (!layout) {
        if (inspectMetadata(row)) titleUnitInvalid = true;
        // 页眉可包含打印日期。若页眉区出现独立交易日期和金额，必须人工复核。
        if (looksLikeTransaction(row.cells)) {
          errors.push({code:'statement_row_before_header', location:row.location});
        }
        continue;
      }
      if (titleUnitInvalid || headerUnitInvalid || layout.problem || isFooter(row.cells)) continue;
      const cells = [...row.cells];
      for (const index of layout.accountColumns) {
        observeAccount(cells[index], row.numericColumns?.includes(index), row.location, accounts, errors);
      }
      if (layout.unitColumns.some(index => !yuanUnit.test(joinUnitParts(unitText(cells[index]))))) {
        errors.push({code:'statement_currency_or_unit_unsupported', field:'currency', location:row.location});
        continue;
      }
      const {indices} = layout;
      const dateIndex = indices.get('date');
      const rawDate = String(cells[dateIndex] ?? '');
      if (row.numericColumns?.includes(dateIndex) && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate) &&
          !(manual?.dateFormat === 'YYYYMMDD' && /^\d{8}$/.test(rawDate))) {
        errors.push({code:'statement_excel_date_format', field:'date', location:row.location});
        continue;
      }
      const wrongUnit = ['debit','credit','amount','balance'].find(field =>
        indices.has(field) && row.nonMoneyColumns?.includes(indices.get(field)));
      if (wrongUnit) {
        errors.push({code:'statement_excel_amount_format', field:wrongUnit, location:row.location});
        continue;
      }
      if (layout.signed) cells[indices.get('direction')] = 'inflow';
      if (!manual) cells[dateIndex] = normalizedDate(cells[dateIndex]);
      if (indices.has('refId') && row.numericColumns?.includes(indices.get('refId'))) {
        errors.push({code:'statement_numeric_reference', field:'refId', location:row.location});
        continue;
      }
      if (indices.has('currency')) {
        const n = indices.get('currency');
        if (['人民币','人民币元','RMB','CNY'].includes(String(cells[n] ?? '').trim().toUpperCase())) cells[n] = 'CNY';
      }
      const priorErrors = errors.length;
      const location = checkOcrAmounts(cells, indices, row.location, verified, errors);
      const normalized = normalizeBankRow({ cells, headerIndex:indices, mapping:layout.mapping, period });
      if (!normalized.ok) {
        const pendingFields = new Set(errors.slice(priorErrors).map(error => error.field));
        for (const {field, code} of normalized.errors) {
          if (!pendingFields.has(field)) errors.push({field, code, location:row.location});
        }
        continue;
      }
      if (errors.length !== priorErrors) continue;
      if (layout.mapping.amountMode === 'debit_credit' && layout.directionColumns.some(index => {
        const declared = unitText(cells[index]).toLowerCase();
        return declared && !directions[normalized.row.direction].includes(declared);
      })) {
        errors.push({code:'statement_direction_conflict', field:'direction', location:row.location});
        continue;
      }
      locations.push(location);
      lines.push(canonicalLine(normalized.row));
      if (locations.length > BANK_CSV_LIMITS.maxRows) throw statementError('statement_row_limit', '单次导入的流水行数过多。');
    }
  }
  if (!locations.length && !errors.length) errors.push({code:'statement_no_transactions'});
  return { csvText:lines.join('\n'), mapping:canonicalMapping, locations, errors, accountNumbers:[...accounts.values()] };
}

export async function extractBankStatement(source, options = {}, readAmounts) {
  if (!Buffer.isBuffer(source.bytes) || !source.bytes.length || source.bytes.length > maxOriginalBytes) {
    throw statementError('statement_file_size_invalid', '请选择非空且不超过 24 MiB 的原件。');
  }
  const sha256 = createHash('sha256').update(source.bytes).digest('hex');
  if (source.sha256 !== undefined && source.sha256 !== sha256) {
    throw statementError('statement_file_changed', '原件字节与所选文件摘要不一致。');
  }
  const excel = excelTypes.has(source.extension);
  if (!excel && (options.sheet !== undefined || options.headerRow !== undefined)) {
    throw statementError('statement_excel_option', '--sheet 和 --header-row 仅适用于 Excel。');
  }
  const parsed = excel ? await readBankExcelTables(source.bytes, source.extension) :
    await readBankVisualTables(source.bytes, source.extension, options);
  let projection = projectStatementTables(parsed, options);
  if (readAmounts && projection.errors.length && projection.errors.every(issue => issue.code === 'statement_ocr_amount_review')) {
    const values = await readAmounts(projection.errors);
    if (!Array.isArray(values) || values.length !== projection.errors.length) throw statementError('statement_cancelled','本次金额尚未人工核实。');
    const verified = new Map(projection.errors.map((issue,i) => [amountKey(issue.location,issue.field),values[i]]));
    projection = projectStatementTables(parsed, options, verified);
  }
  const {csvText, mapping, locations, errors, accountNumbers} = projection;
  const format = source.extension === '.jpeg' ? 'jpg' : source.extension.slice(1);
  return { csvText, mapping, errors, statement:{sha256, format, locations, ...(accountNumbers.length && {accountNumbers})} };
}
