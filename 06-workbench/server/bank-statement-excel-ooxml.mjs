// 读取银行工作簿的字面单元格和实际打印页眉页脚，保留各自的位置。
import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const documentRels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRels = 'http://schemas.openxmlformats.org/package/2006/relationships';
const contentTypes = 'http://schemas.openxmlformats.org/package/2006/content-types';

function requireXml(condition) {
  if (!condition) throw Object.assign(new Error('工作簿结构或单元格无法核实。'), { code: 'statement_excel_unreadable' });
}

function visit(bytes, namespace, { open, text, close }) {
  requireXml(bytes);
  const parser = new SaxesParser({ xmlns: true });
  const path = [];
  let count = 0;
  parser.on('doctype', () => requireXml(false));
  parser.on('error', () => requireXml(false));
  parser.on('opentag', node => {
    requireXml(++count <= 100000 && path.length < 32);
    path.push(node.uri === namespace ? node.local : '');
    open?.(path, node);
  });
  parser.on('text', value => text?.(path, value));
  parser.on('closetag', node => {
    if (node.uri === namespace) close?.(path);
    path.pop();
  });
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close();
}

function partName(target) {
  const name = target.startsWith('/') ? target.slice(1) : 'xl/' + target;
  requireXml(name.startsWith('xl/') && !/[\\:?#]/.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..'));
  return name;
}

function metadata(parts) {
  const links = new Map();
  let workbookLinks = 0;
  for (const name of Object.keys(parts).filter(name => name.endsWith('.rels'))) {
    visit(parts[name], packageRels, { open(path, node) {
      if (path.join('/') !== 'Relationships/Relationship') return;
      const { Id, Type, Target, TargetMode } = node.attributes;
      requireXml(!TargetMode || TargetMode.value === 'Internal');
      if (name === '_rels/.rels' && Type?.value === documentRels + '/officeDocument') {
        requireXml(Target?.value.replace(/^\//, '') === 'xl/workbook.xml');
        workbookLinks++;
      }
      if (name === 'xl/_rels/workbook.xml.rels') {
        requireXml(Id && Type && Target && !links.has(Id.value));
        links.set(Id.value, { type: Type.value, name: partName(Target.value) });
      }
    } });
  }
  requireXml(workbookLinks === 1);
  let plainWorkbook = false;
  visit(parts['[Content_Types].xml'], contentTypes, { open(path, { attributes }) {
    if (path.at(-1) === 'Override' && attributes.PartName?.value === '/xl/workbook.xml') {
      plainWorkbook = attributes.ContentType?.value === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
    }
  } });
  requireXml(plainWorkbook);
  const sheets = [];
  let date1904 = false;
  visit(parts['xl/workbook.xml'], main, { open(path, { attributes }) {
    if (path.join('/') === 'workbook/workbookPr') date1904 = ['1', 'true'].includes(attributes.date1904?.value);
    if (path.join('/') !== 'workbook/sheets/sheet') return;
    const name = attributes.name?.value;
    const id = Object.values(attributes).find(a => a.uri === documentRels && a.local === 'id')?.value;
    const link = links.get(id);
    requireXml(name && !sheets.some(s => s.name === name) && link && sheets.length < 64);
    if (link.type === documentRels + '/worksheet') {
      sheets.push({ name, visible: (attributes.state?.value ?? 'visible') === 'visible', file: link.name });
    }
  } });
  const related = type => {
    const matches = [...links.values()].filter(link => link.type === documentRels + '/' + type);
    requireXml(matches.length <= 1);
    return matches.length ? parts[matches[0].name] : null;
  };
  return { sheets, date1904, strings: related('sharedStrings'), styles: related('styles') };
}

function readStrings(bytes) {
  const strings = [];
  if (!bytes) return strings;
  let value = '';
  visit(bytes, main, {
    text(path, chunk) {
      if (path.join('/') === 'sst/si/t' || path.join('/') === 'sst/si/r/t') value += chunk;
      requireXml(value.length <= 4096);
    },
    close(path) {
      if (path.join('/') === 'sst/si') { strings.push(value); value = ''; }
    },
  });
  return strings;
}

function readFormats(bytes) {
  if (!bytes) return [0];
  const formats = [], codes = new Map();
  visit(bytes, main, { open(path, { attributes }) {
    if (path.join('/') === 'styleSheet/numFmts/numFmt') codes.set(Number(attributes.numFmtId.value), attributes.formatCode.value);
    if (path.join('/') === 'styleSheet/cellXfs/xf') formats.push(Number(attributes.numFmtId?.value ?? 0));
  } });
  return formats.map(id => codes.get(id) ?? id);
}

function cellPosition(reference) {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/.exec(reference);
  requireXml(match);
  const column = [...match[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
  const row = Number(match[2]);
  requireXml(column < 16384 && row <= 1048576);
  return { row, column };
}

function readWorksheet(bytes, formats, strings) {
  const rows = [], printFields = [];
  const mergedByRow = new Map();
  const formulaLastRow = new Uint32Array(256);
  const printPath = 'worksheet/headerFooter/';
  let useEven = false, useFirst = false, printText = '';
  let row, cell, lastRow = 0, lastColumn = -1;
  const dataPath = 'worksheet/sheetData/row', cellPath = dataPath + '/c';
  visit(bytes, main, {
    open(path, { attributes }) {
      const key = path.join('/');
      const parent = path.slice(0, -1).join('/');
      if (key === 'worksheet/headerFooter') {
        useEven = ['1', 'true'].includes(attributes.differentOddEven?.value);
        useFirst = ['1', 'true'].includes(attributes.differentFirst?.value);
      } else if (parent === 'worksheet/headerFooter') printText = '';
      if (key === 'worksheet/mergeCells/mergeCell') {
        const ends = (attributes.ref?.value ?? '').split(':');
        requireXml(ends.length <= 2);
        const first = cellPosition(ends[0]), last = cellPosition(ends.at(-1));
        requireXml(first.row <= last.row && first.column <= last.column);
        if (first.row <= 10000 && first.column < 256 && first.column < last.column) {
          const ranges = mergedByRow.get(first.row) ?? {};
          const end = Math.min(last.column,255);
          requireXml(Object.entries(ranges).every(([left,right]) => end < Number(left) || right < first.column));
          ranges[first.column] = end;
          mergedByRow.set(first.row,ranges);
        }
      }
      if (parent === 'worksheet/sheetData') requireXml(key === dataPath);
      if (parent === dataPath) requireXml(key === cellPath);
      if (key === dataPath) {
        const number = Number(attributes.r?.value ?? lastRow + 1);
        requireXml(Number.isSafeInteger(number) && number > lastRow && number <= 10000);
        row = { number, cells: [], numericColumns: [], invalidCells: [], formats: {} };
        lastRow = number;
        lastColumn = -1;
      } else if (key === cellPath) {
        let column = lastColumn + 1;
        if (attributes.r) {
          const position = cellPosition(attributes.r.value);
          requireXml(position.row === row.number);
          column = position.column;
        }
        requireXml(column > lastColumn && column < 256);
        lastColumn = column;
        cell = { column, type: attributes.t?.value ?? 'n', style: Number(attributes.s?.value ?? 0), value: '', formula: false };
      } else if (key === cellPath + '/f') {
        cell.formula = true;
        // 数组和模拟运算表只在左上格存公式，区域内其余格可只存看似普通的数值或文字缓存。
        if (['array', 'dataTable'].includes(attributes.t?.value)) {
          const references = (attributes.ref?.value ?? '').split(':');
          requireXml(references.length <= 2);
          const first = cellPosition(references[0]), last = cellPosition(references.at(-1));
          requireXml(first.row === row.number && first.column === cell.column &&
            last.row >= first.row && last.column >= first.column);
          for (let col = first.column; col <= last.column && col < formulaLastRow.length; col++) {
            formulaLastRow[col] = Math.max(formulaLastRow[col], last.row);
          }
        }
      }
    },
    text(path, chunk) {
      const key = path.join('/');
      if (path.length === 3 && key.startsWith(printPath)) {
        printText += chunk;
        requireXml(printText.length <= 4096);
      }
      if (key === cellPath + '/v' || key === cellPath + '/is/t' || key === cellPath + '/is/r/t') {
        cell.value += chunk;
        requireXml(cell.value.length <= 4096);
      }
    },
    close(path) {
      const key = path.join('/');
      if (path.length === 3 && key.startsWith(printPath)) {
        const slot = /^(odd|even|first)(Header|Footer)$/.exec(path[2]);
        if (slot && printText && (slot[1] === 'odd' || (slot[1] === 'even' ? useEven : useFirst))) {
          const text = printText.replace(/_x([\da-f]{4})_/giu, (_, digits) => String.fromCharCode(parseInt(digits, 16)));
          printFields.push({ section: 'print' + slot[2], variant: slot[1], text });
        }
      }
      if (key === cellPath) {
        const { column, type, style, value, formula } = cell;
        while (row.cells.length <= column) row.cells.push('');
        if (formula || row.number <= formulaLastRow[column]) row.invalidCells.push([column, 'statement_excel_formula']);
        else if (type === 's') {
          requireXml(/^(0|[1-9]\d*)$/.test(value) && Number(value) < strings.length);
          row.cells[column] = strings[Number(value)];
        } else if (type === 'inlineStr' || type === 'str') row.cells[column] = value;
        else if (type === 'n') {
          if (value !== '') {
            requireXml(Number.isSafeInteger(style) && style >= 0 && style < formats.length);
            row.cells[column] = value;
            row.numericColumns.push(column);
            row.formats[column] = formats[style];
          }
        } else if (type === 'd' && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)?$/.test(value)) {
          row.cells[column] = value.slice(0, 10);
        } else row.invalidCells.push([column, 'statement_excel_cell_unsupported']);
        // Excel 的下划线转义会改变显示值；在无法核对原文时交还操作者。
        if (/_x[0-9a-f]{4}_/i.test(row.cells[column])) {
          row.cells[column] = '';
          row.invalidCells.push([column, 'statement_excel_string_escape']);
        }
      } else if (key === dataPath) rows.push(row);
    },
  });
  // mergeCells 常在 sheetData 之后；只给主格附上原件印出的横向边界。
  for (const row of rows) {
    const ends = mergedByRow.get(row.number);
    if (ends) row.mergedColumnEnds = ends;
  }
  return { rows, printFields };
}

// 原读取器先验证 ZIP 实际解压量；在同一份字节上取银行字段、原始数值类型和确切位置。
export function readBankSpreadsheetParts(bytes, selectedSheet) {
  let count = 0, total = 0;
  requireXml(bytes.length > 0 && bytes.length <= 5 * 1024 * 1024);
  const parts = unzipSync(bytes, { filter: entry => {
    total += entry.originalSize;
    requireXml(++count <= 100 && entry.originalSize <= 4 * 1024 * 1024 && total <= 16 * 1024 * 1024);
    requireXml(!/vbaProject\.bin|\/(?:embeddings|externalLinks)\//i.test(entry.name));
    return /\.(?:xml|rels)$/.test(entry.name);
  } });
  const book = metadata(parts);
  const formats = readFormats(book.styles), strings = readStrings(book.strings);
  return book.sheets.filter(sheet => sheet.visible && (selectedSheet === undefined || selectedSheet === sheet.name))
    .map(sheet => ({ name: sheet.name, date1904: book.date1904, ...readWorksheet(parts[sheet.file], formats, strings) }));
}
