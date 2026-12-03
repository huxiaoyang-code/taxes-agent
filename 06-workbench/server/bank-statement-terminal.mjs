import { createInterface } from 'node:readline';
import { formatCents } from './bank-import.mjs';
import { statementError } from './bank-statement-source.mjs';

const statusNames = {new:'新增', duplicate:'已存在', suspected:'疑似重复', conflict:'内容冲突'};
const reviewHints = {
  statement_header_missing:'未找到明确的流水表头。请核对本页或提供列映射。',
  statement_header_ambiguous:'无法确定日期、金额和收支的对应列，请提供列映射。',
  statement_direction_conflict:'原件另列的收支标记与金额列无法相互印证，请核对原行。',
  statement_numeric_reference:'流水号存成了数值，请核对原始文本及前导零。',
  statement_excel_date_format:'日期是未声明日历格式的数值，请核对原件。',
  statement_excel_amount_format:'单元格的显示单位与货币金额不符。',
  statement_currency_or_unit_unsupported:'原件声明的币种或金额单位与人民币元账户不符。',
  statement_bank_account_mismatch:'原件所列本方银行账号与所选银行账户的登记号码不符，请核对账户。',
  statement_bank_account_unverified:'请核对原件及银行账户登记中的完整本方账号，确保前导零可辨。',
  statement_ocr_amount_review:'OCR 的小数位不明确，办理导入时须对照原件输入金额。',
};
const moneyNames = {debit:'收入', credit:'支出', amount:'金额', balance:'余额'};
const safely = value => JSON.stringify(String(value ?? '')).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '�');

function position(where = {}) {
  if (!where || Object.keys(where).length === 0) return '整批';
  if (where.section === 'printHeader' || where.section === 'printFooter') {
    const pages = {odd:'默认或奇数页', even:'偶数页', first:'首页', all:'各页'};
    return `工作表 ${safely(where.sheet)} ${pages[where.variant] ?? ''}打印${where.section === 'printHeader' ? '页眉' : '页脚'}`;
  }
  if (where.sheet !== undefined) return `工作表 ${safely(where.sheet)} 第 ${where.row ?? '?'} 行`;
  return `第 ${where.page ?? '?'} 页 第 ${where.line ?? '?'} 行`;
}

export function renderStatementPreview(review) {
  const { scope, rows, errors } = review;
  const lines = [`账套 ${scope.accountSetId} ${safely(scope.accountSetName)}，银行账户 ${safely(scope.bankAccountId)}，来源 ${safely(review.sourceId ?? scope.registeredSourceId)}，期间 ${review.period}，币种 ${scope.currency}`,
    `原件 ${safely(review.fileName)}，SHA-256 ${review.statementSha256}，批次 ${safely(review.batchId)}`];
  for (const row of rows) {
    const similar = row.similarRowsInFile > 1 ? '（本文件内有相似行，请核对是否为不同交易）' : '';
    const ocr = row.location.ocr ? '（本机 OCR，请对看原图）' : '';
    const candidates = row.candidateIds?.length ? `  待核候选流水 ${row.candidateIds.join('、')}` : '';
    lines.push(`${position(row.location)}${ocr}  ${row.date}  ${row.direction === 'inflow' ? '收入' : '支出'} ${formatCents(row.amountCents)} 元  ${statusNames[row.status] ?? row.status}${similar}${candidates}  ${safely(row.refId)} ${safely(row.summary)}`);
  }
  for (const error of errors) {
    const observed = error.observed === undefined ? '' : ` OCR 读数 ${safely(error.observed)}`;
    lines.push(`待核  ${position(error.location)}  ${moneyNames[error.field] ?? error.field ?? ''}${observed} ${error.code} ${reviewHints[error.code] ?? ''}`);
  }
  const totals = review.counts;
  if (totals) lines.push(`拟新增 ${totals.new} 笔，已存在 ${totals.duplicate} 笔，疑似重复 ${totals.suspected} 笔，冲突 ${totals.conflict} 笔。`);
  if (totals?.suspected) lines.push('疑似重复的行先进入待核队列，核对候选后再决定复用原流水或另记一笔。');
  if (errors.length) lines.push(`待核错误 ${errors.length} 项，须重新预检后办理。`);
  return lines.join('\n');
}

async function atTerminal(input, output, run) {
  if (!input.isTTY || !output.isTTY) throw statementError('statement_confirmation_required', '请在本机交互终端核对并确认本笔导入。');
  const dialog = createInterface({ input, terminal:false });
  dialog.once('SIGINT', () => dialog.close());
  try {
    return await run(dialog[Symbol.asyncIterator]());
  } finally {
    dialog.close();
  }
}

export function reviewOcrAmounts(issues, target, input = process.stdin, output = process.stderr) {
  return atTerminal(input, output, async lines => {
    output.write(`核对 ${safely(target.fileName)}，账套 ${target.accountSetId}，账户 ${safely(target.bankAccountId)}，期间 ${target.period}。\n`);
    const values = [];
    for (const issue of issues) {
      output.write(`${position(issue.location)} ${moneyNames[issue.field]}，OCR 读数 ${safely(issue.observed)}。对照原件输入两位小数金额，回车取消：`);
      const {done,value} = await lines.next();
      if (done || !value.trim()) throw statementError('statement_cancelled','已取消银行流水导入。');
      values.push(value.trim());
    }
    return values;
  });
}

export function confirmStatementAtTerminal(review, input = process.stdin, output = process.stderr) {
  return atTerminal(input, output, async lines => {
    output.write(renderStatementPreview(review) + '\n核对原件后输入 IMPORT 确认本批，回车取消：');
    const {done, value} = await lines.next();
    if (done || value.trim() !== 'IMPORT') throw statementError('statement_cancelled', '已取消银行流水导入。');
  });
}
