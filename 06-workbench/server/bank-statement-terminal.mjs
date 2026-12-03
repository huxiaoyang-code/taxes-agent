import { createInterface } from 'node:readline';
import { formatCents } from './bank-import.mjs';
import { statementAccountDigest } from './bank-statement-account.mjs';
import { statementError } from './bank-statement-source.mjs';

const statusNames = {new:'新增', duplicate:'已存在', suspected:'疑似重复', conflict:'内容冲突', unverified:'待补核'};
const reviewHints = {
  statement_header_missing:'未找到明确的流水表头。请核对本页或提供列映射。',
  statement_header_ambiguous:'无法确定日期、金额和收支的对应列，请提供列映射。',
  statement_direction_conflict:'原件另列的收支标记与金额列无法相互印证，请核对原行。',
  statement_numeric_reference:'流水号存成了数值，请核对原始文本及前导零。',
  statement_excel_date_format:'日期是未声明日历格式的数值，请核对原件。',
  statement_excel_amount_format:'单元格的显示单位与货币金额不符。',
  statement_currency_or_unit_unsupported:'请核对原处标注的币种和计量单位。本批须能确认为人民币元。',
  statement_bank_account_mismatch:'原件所列本方银行账号与所选银行账户的登记号码不符，请核对账户。',
  statement_bank_account_unverified:'请核对原件及银行账户登记中的完整本方账号，确保前导零可辨。',
  statement_ocr_amount_review:'OCR 的小数位不明确，办理导入时须对照原件输入金额。',
  bank_statement_ocr_disagreement:'同一行的两次识别结果不同，请核对所列位置并换用清晰原件。',
  bank_statement_image_metadata_unread:'页边图片仍有无法辨认的印字，请提供能读清页眉或页脚的结单。',
  bank_statement_image_metadata_unclear:'页边图片中的字段或数值无法核实，请核对原位置。',
  bank_statement_image_metadata_uncertain:'页边图片的识别结果不一致，请提供清晰原件。',
  statement_excel_formula:'此处显示公式结果，请核对银行出具的原始值或使用同一结单的 PDF。',
};
const moneyNames = {debit:'收入', credit:'支出', amount:'金额', balance:'余额'};
const safely = value => JSON.stringify(String(value ?? '')).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '�');

function position(where = {}) {
  if (!where || Object.keys(where).length === 0) return '整批';
  if (where.section === 'sheetName') return `工作表名称 ${safely(where.sheet)}`;
  if (where.section === 'printHeader' || where.section === 'printFooter') {
    const pages = {odd:'默认或奇数页', even:'偶数页', first:'首页', all:'各页'};
    return `工作表 ${safely(where.sheet)} ${pages[where.variant] ?? ''}打印${where.section === 'printHeader' ? '页眉' : '页脚'}`;
  }
  if (where.sheet !== undefined) return `工作表 ${safely(where.sheet)} 第 ${where.row ?? '?'} 行`;
  return `第 ${where.page ?? '?'} 页 第 ${where.line ?? '?'} 行`;
}

export function renderStatementPreview(review) {
  const { scope, rows, errors } = review;
  const checks = review.requiredChecks ?? [];
  const unitVerified = review.yuanUnitVerified ?? !checks.includes('yuanUnit');
  const lines = [`账套 ${scope.accountSetId} ${safely(scope.accountSetName)}，银行账户 ${safely(scope.bankAccountId)}，来源 ${safely(review.sourceId ?? scope.registeredSourceId)}，期间 ${review.period}，账户登记币种 ${scope.currency}`,
    `原件 ${safely(review.fileName)}，SHA-256 ${review.statementSha256}，批次 ${safely(review.batchId)}`];
  if (review.readPlan?.columns) {
    const plan = review.readPlan;
    const names = {date:'日期',summary:'摘要',refId:'流水号',direction:'收支方向',signed:'带符号金额',currency:'币种',...moneyNames};
    lines.push(`原件第 ${plan.table} 张表 / 页，第 ${plan.headerRow} 行。请对照原件核对以下列的含义。`);
    for (const [field,column] of Object.entries(plan.columns))
      lines.push(`第 ${column} 列 ${safely(review.readFields[field])} → ${names[field]}`);
  }
  for (const pair of review.readPlan?.pairs ?? [])
    lines.push(`第 ${pair.table} 张表 / 页，第 ${pair.row} 行，${pair.order === 'value-label' ? '先印值、后印字段名' : '先印字段名、后印值'}。`);
  if (checks.includes('bankAccount')) lines.push('待补核  本方银行账号。办理导入时，请对照完整资料核实账号和前导零。');
  if (checks.includes('yuanUnit')) lines.push('待补核  金额单位。办理导入时，请对照完整资料核实金额是否以人民币元计量。');
  for (const row of rows) {
    const similar = row.similarRowsInFile > 1 ? '（本文件内有相似行，请核对是否为不同交易）' : '';
    const ocr = row.location.ocr ? '（本机 OCR，请对看原图）' : '';
    const candidates = row.candidateIds?.length ? `  待核候选流水 ${row.candidateIds.join('、')}` : '';
    const value = formatCents(row.amountCents);
    const amount = unitVerified ? `${value} 元` : `原件数值 ${value}（单位待核）`;
    lines.push(`${position(row.location)}${ocr}  ${row.date}  ${row.direction === 'inflow' ? '收入' : '支出'} ${amount}  ${statusNames[row.status] ?? row.status}${similar}${candidates}  ${safely(row.refId)} ${safely(row.summary)}`);
  }
  for (const error of errors) {
    const observed = error.observed === undefined ? '' : ` OCR 读数 ${safely(error.observed)}`;
    lines.push(`待核  ${position(error.location)}  ${moneyNames[error.field] ?? error.field ?? ''}${observed} ${error.code} ${reviewHints[error.code] ?? ''}`);
  }
  const totals = review.counts;
  if (totals?.unverified) lines.push(`待补核 ${totals.unverified} 笔。`);
  else if (totals) lines.push(`拟新增 ${totals.new} 笔，已存在 ${totals.duplicate} 笔，疑似重复 ${totals.suspected} 笔，冲突 ${totals.conflict} 笔。`);
  if (totals?.suspected) lines.push('疑似重复的行先进入待核队列，核对候选后再决定复用原流水或另记一笔。');
  if (errors.length) lines.push(`待核错误 ${errors.length} 项，须重新预检后办理。`);
  return lines.join('\n');
}

async function atTerminal(input, output, run, hideInput = false) {
  if (!input.isTTY || !output.isTTY || (input === process.stdin && !process.stdout.isTTY)) {
    throw statementError('statement_confirmation_required', '请在本机交互终端核对并确认本笔导入。');
  }
  // 隐藏输入时 readline 负责逐键编辑与恢复终端；不给它输出流，也不保存输入历史。
  const dialog = createInterface({input, terminal:hideInput, historySize:0});
  dialog.once('SIGINT', () => dialog.close());
  try {
    if (hideInput && !input.isRaw) throw statementError('statement_confirmation_required', '此终端无法关闭输入回显，请在本机重新核对。');
    return await run(dialog[Symbol.asyncIterator]());
  } finally {
    dialog.close();
  }
}

export function reviewOcrAmounts(issues, target, input = process.stdin, output = process.stderr) {
  return atTerminal(input, output, async lines => {
    output.write(`核对 ${safely(target.fileName)}，账套 ${target.accountSetId} ${safely(target.accountSetName)}，银行账户 ${safely(target.bankAccountId)}，来源 ${safely(target.sourceId)}，期间 ${target.period}。\n`);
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

export function reviewStatementField(field, initialReview, input = process.stdin, output = process.stderr) {
  const account = field === 'bankAccount';
  if (!account && field !== 'yuanUnit') throw statementError('statement_review_required', '请重新预检并核对本批原件。');
  return atTerminal(input, output, async lines => {
    if (initialReview) output.write(renderStatementPreview(initialReview) + '\n');
    output.write(account ? '请对照完整资料输入完整本方账号，保留前导零（输入不回显，回车取消）：' :
      '请对照完整资料核实金额单位，确为人民币元时输入人民币元，回车取消：');
    const {done, value} = await lines.next();
    if (account) output.write('\n');
    if (done || !value.trim()) throw statementError('statement_cancelled', '已取消银行流水导入。');
    if (account) {
      const bankAccountDigest = statementAccountDigest(value);
      if (!bankAccountDigest) throw statementError('statement_bank_account_unverified', '请对照完整资料核实本方银行账号，保留前导零后重新导入。');
      return {bankAccountDigest};
    }
    if (value.trim() !== '人民币元') throw statementError('statement_currency_or_unit_unsupported', '本批导入需要完整资料明确标示金额按人民币元计量。');
    return {yuanUnit:'CNY'};
  }, account);
}

export function confirmStatementAtTerminal(review, input = process.stdin, output = process.stderr) {
  return atTerminal(input, output, async lines => {
    output.write(renderStatementPreview(review) + '\n核对原件后输入 IMPORT 确认本批，回车取消：');
    const {done, value} = await lines.next();
    if (done || value.trim() !== 'IMPORT') throw statementError('statement_cancelled', '已取消银行流水导入。');
  });
}
