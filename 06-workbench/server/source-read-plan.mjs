import { createHash } from 'node:crypto';

// 位置都从 1 起算。计划只引用原件，不能携带替换原值、跳过数据行或写库的指令。
export const sourceReadDigest = bytes => createHash('sha256').update(bytes).digest('hex');
const positive = value => Number.isSafeInteger(value) && value > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));

export function readPlanError(code = 'source_read_plan_invalid') {
  return Object.assign(new Error(code), {code});
}

// 这里只判断原件是否明示了不兼容的货币或尺度。空白不证明单位是元，正向证据由业务读取器核验。
const incompatibleDenomination = /(?:[十百千万亿仟佰拾萬億]+(?:人民[币幣])?[元圆圓]|(?:人民币|人民幣)[角分]|[美港澳加新欧日韩台坡星][元圆圓币幣金镑鎊]|英[镑鎊]|外[币幣]|原[币幣]|日円|(?:USD|EUR|HKD|JPY|GBP|AUD|CAD|CHF|SGD|KRW|TWD)(?![a-z])|[$€£₩]|(?:cents?|percent)(?![a-z]))/iu;
const statedScale = /(?:^|[([【:=为以按用或、/\d]|人民币)(?:角分|角|分|百|千|万|亿)(?=$|[)\]】/、,。;或为填列计示记折整])/u;
const yuanValue = /^(?:元|圆|圓|人民币|人民幣|人民币元|人民币圆|人民幣元|CNY|RMB|¥|(?:人民币|人民幣|CNY|RMB)\(元\)|元\((?:人民币|人民幣|CNY|RMB)\))$/iu;
const yuanPrecision = /\((?:列至|计至|精确到|保留到)(?:角分|分)\)$/u;
const monetaryNoun = /(?:金额|金額|单价|單價|税额|稅額|税款|余额|幣別|币别|币种|幣種|货币|貨幣|本位币|本位幣|计价单位|計價單位|(?:^|[,(【])(?:单位|單位)[:=])/u;

export function hasUnsupportedMoneyUnit(value, context = 'text') {
  const text = String(value ?? '').normalize('NFKC').trim();
  if (!text) return false;
  const compact = text.replace(/[^\S\n]+/gu,'').replace(yuanPrecision,'');
  if (context === 'unit' || context === 'currency') return !yuanValue.test(compact);
  const incompatible = part => incompatibleDenomination.test(part) || statedScale.test(part);
  if (context === 'money') return incompatible(compact) || /[%‰]/u.test(compact);
  // 正文可能还写了货物数量单位或交易附言。只取金额声明所在短句和独立的“单位”标注。
  return compact.split(/[;,。\n]/u).some(sentence => {
    const declaration = monetaryNoun.exec(sentence);
    if (!declaration) return false;
    const tail = sentence.slice(declaration.index);
    if (!/(?:单位|單位|币种|幣種|币别|幣別|货币|貨幣|本位币|本位幣|[以按用(（]|填[列报報]|[表列]示)/u.test(tail)) return false;
    if (incompatible(tail)) return true;
    // 明示金融字段使用陌生币种时也须停下。商品的“单位：箱”并非货币声明。
    const named = /(?:金额单位|金額單位|币种|幣種|货币单位|貨幣單位|本位币|本位幣)(?:均?为|均?為|[:=])([^()[\]【】、/]+)/u.exec(tail);
    return Boolean(named && !yuanValue.test(named[1]) && !/^(?:人民币|人民幣|CNY|RMB|元|圆|圓)(?:填列|列示|计价|記載|计算|整)/iu.test(named[1]));
  });
}

export function validateReadPlan(plan, {kind, sha256}) {
  if (!only(plan, ['kind','sourceSha256','table','headerRow','columns','pairs']) || plan.kind !== kind)
    throw readPlanError();
  if (!/^[a-f0-9]{64}$/u.test(sha256) || plan.sourceSha256 !== sha256)
    throw readPlanError('source_read_plan_source_changed');
  if (plan.columns !== undefined) {
    if (!positive(plan.table) || !positive(plan.headerRow) || !object(plan.columns) ||
        !Object.keys(plan.columns).length || Object.keys(plan.columns).length > 64 ||
        !Object.values(plan.columns).every(positive)) throw readPlanError();
  } else if (plan.table !== undefined || plan.headerRow !== undefined || !plan.pairs?.length) throw readPlanError();
  if (plan.pairs !== undefined) {
    if (kind !== 'bank' || !Array.isArray(plan.pairs) || plan.pairs.length > 512) throw readPlanError();
    const seen = new Set();
    for (const entry of plan.pairs) {
      if (!only(entry, ['table','row','order']) || !positive(entry.table) || !positive(entry.row) ||
          !['label-value','value-label'].includes(entry.order)) throw readPlanError();
      const key = [entry.table, entry.row].join('/');
      if (seen.has(key)) throw readPlanError();
      seen.add(key);
    }
  }
  return plan;
}

// 已有业务表头的含义不能调换或省略。陌生表头依靠原列位置，语义和原值仍交给各领域复核。
export function readPlanColumns(plan, cells, {fields, required = [], classify = () => undefined}) {
  if (!Array.isArray(cells) || !object(plan.columns)) throw readPlanError('source_read_plan_header_missing');
  const names = {}, used = new Set();
  for (const [field, column] of Object.entries(plan.columns)) {
    if (!fields.includes(field) || !positive(column) || column > cells.length || used.has(column))
      throw readPlanError('source_read_plan_columns_invalid');
    const label = cells[column-1];
    if (typeof label !== 'string' || !label.trim() || label.length > 200 || !/\p{L}/u.test(label) ||
        cells.filter(cell => cell === label).length !== 1) throw readPlanError('source_read_plan_header_ambiguous');
    const meaning = classify(label);
    if (meaning && meaning !== field) throw readPlanError('source_read_plan_field_conflict');
    names[field] = label;
    used.add(column);
  }
  if (required.some(field => !Object.hasOwn(names, field))) throw readPlanError('source_read_plan_columns_missing');
  for (const [index, label] of cells.entries()) {
    const meaning = classify(label);
    if (fields.includes(meaning) && plan.columns[meaning] !== index+1) throw readPlanError('source_read_plan_field_conflict');
  }
  return names;
}

export function readPlanRow(tables, plan) {
  const table = tables[plan.table-1];
  const rows = table?.rows.filter(row => !row.carriedHeader && (row.location.row ?? row.location.line) === plan.headerRow);
  if (rows?.length !== 1) throw readPlanError('source_read_plan_header_missing');
  return rows[0];
}

export function printedCells(row) {
  const blanks = new Set(row.blankColumns ?? []);
  const cells = [];
  const lastPrintedColumn = Math.max(-1, ...blanks, ...Object.keys(row.mergedColumnEnds ?? {}), ...Object.keys(row.mergedRowEnds ?? {}));
  const width = Math.max(row.cells.length, lastPrintedColumn+1);
  for (let index = 0; index < width; index++) {
    if (String(row.cells[index] ?? '').trim() || blanks.has(index) || row.mergedColumnEnds?.[index] !== undefined ||
        row.mergedRowEnds?.[index] !== undefined) cells.push(index);
    index = row.mergedColumnEnds?.[index] ?? index;
  }
  return cells;
}

function valueType(value) {
  const text = String(value ?? '').trim();
  if (!text) return 'blank';
  if (/[＊*●•×]{2,}/u.test(text)) return 'masked';
  if (/^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}/u.test(text)) return 'date-value';
  if (/^[+\-\d,.() ]+$/u.test(text)) return 'number-value';
  return 'text';
}

// 只投影程序给出的固定字段标识和结构。表名、抬头、摘要、编号和金额都不进入此回执。
export function describeReadLayout(tables, {kind, sha256, classify, offset = 0, limit = 30}) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !positive(limit) || limit > 100) throw readPlanError();
  const rows = [];
  let total = 0;
  for (const [tableIndex,table] of tables.entries()) {
    for (const [area, items] of [['body',table.rows],['metadata',table.metadata ?? []]]) {
      for (const row of items) {
        if (row.carriedHeader) continue;
        if (total++ < offset || rows.length === limit) continue;
        const {row:physicalRow, page, line, bbox, unit, section} = row.location;
        const cells = printedCells(row).map(i => {
          const value = row.cells[i];
          return {column:i+1, type:classify(value) || valueType(value),
            ...(row.mergedColumnEnds?.[i] !== undefined && {throughColumn:row.mergedColumnEnds[i]+1}),
            ...(row.mergedRowEnds?.[i] !== undefined && {throughRow:row.mergedRowEnds[i]})};
        });
        rows.push({table:tableIndex+1, area, row:physicalRow ?? line, ...(page && {page}),
          ...(bbox && {bbox,unit}), ...(section && {section}), cells});
      }
    }
  }
  return {kind, sourceSha256:sha256, tableCount:tables.length, rows, totalRows:total,
    nextOffset:offset+rows.length < total ? offset+rows.length : null};
}
