import { createHash } from 'node:crypto';

// 按文本保留前导零。尾号、掩码和 Excel 转成数值的账号均不足以核实归属。
export function statementAccountDigest(value) {
  if (typeof value !== 'string') return null;
  const text = value.normalize('NFKC').trim();
  if (!/^\d+(?:[ \u2010-]+\d+)*$/.test(text)) return null;
  const digits = text.replace(/[ \u2010-]/g, '');
  if (digits.length < 8 || digits.length > 34) return null;
  return createHash('sha256').update(digits).digest('hex');
}
