const invalid = (code,message) => { throw Object.assign(new Error(message),{code}); };

// Excel 将同一对齐区域的片段按出现顺序拼接。字体、字号、颜色只影响字形；
// 不能拿运行时的页码、文件名或图片猜账单单位和账号。
export function printCells(value, sheet) {
  const zones = { L: '', C: '', R: '' };
  let zone = 'C';
  const tokens = value.match(/&&|&"[^"]*"|&K(?:\d{2}\.?[+-]\d{3}|[\da-f]{6})|&\d+|&[PN][+-]\d+|&\[[^\]]+\]|&.|[^&]+|&/gisu) ?? [];
  for (const token of tokens) {
    const code = token.toUpperCase();
    if (['&L', '&C', '&R'].includes(code)) zone = code[1];
    else if (token === '&&') zones[zone] += '&';
    else if (!token.startsWith('&')) zones[zone] += token;
    else if (/^&(?:[BIUESXYOH]$|"[^"]*"$|K(?:\d{2}\.?[+-]\d{3}|[\da-f]{6})$|\d{1,3}$)/iu.test(token)) continue;
    else if (code === '&A' || code === '&[TAB]') zones[zone] += sheet;
    else if (/^&(?:P(?:[+-]\d+)?|\[PAGE\])$/iu.test(token)) zones[zone] += '〔页码〕';
    else if (/^&(?:N(?:[+-]\d+)?|\[PAGES\])$/iu.test(token)) zones[zone] += '〔总页数〕';
    else zones[zone] += '〔未取得的打印字段〕';
  }
  return Object.values(zones).flatMap(text => text
    .replace(/(?:\bpage\s*〔页码〕(?:\s*(?:of|\/)\s*〔总页数〕)?|(?:第\s*)?〔页码〕\s*页(?:\s*[/，,]?\s*(?:共\s*)?〔总页数〕\s*页)?)/giu, '\n')
    .split(/[\r\n]+/u).map(cell => cell.trim())
    .filter(cell => cell && !/^(?:〔页码〕|〔总页数〕)(?:\s*\/\s*〔总页数〕)?$/u.test(cell)));
}

// 两种 Excel 读取器使用同一真实矩形边界。只标注主格，不展开空行，也不复制账号、币种或金额。
export function mergedBoundaries(ranges) {
  const byRow = new Map(), occupiedUntil = new Uint32Array(256);
  for (const [top,bottom,left,right] of ranges.sort((a,b) => a[0] - b[0])) {
    if (top > 10000 || left >= occupiedUntil.length) continue;
    if (top < 1 || top > bottom || left < 0 || left > right) invalid('statement_excel_unreadable','工作表合并范围无效。');
    for (let col = left; col <= right && col < occupiedUntil.length; col++) {
      if (occupiedUntil[col] >= top) invalid('statement_excel_unreadable','工作表合并范围重叠。');
      occupiedUntil[col] = bottom;
    }
    const bounds = byRow.get(top) ?? {};
    if (right > left) (bounds.mergedColumnEnds ??= {})[left] = right;
    if (bottom > top) (bounds.mergedRowEnds ??= {})[left] = bottom;
    byRow.set(top,bounds);
  }
  return byRow;
}
