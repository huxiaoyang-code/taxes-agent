
import { evenSplitAmountCents, formatCents, mulCentsByRatio, mulDivCents, storedCents } from './money.mjs';

export function replayDerivedAmount(basis) {
  if (basis.rule === 'depreciation-straight-line') {
    const initial = storedCents(basis.original);
    const residual = mulCentsByRatio(initial, basis.residualRate);
    const depreciable = initial - residual;
    const schedule = evenSplitAmountCents(depreciable, basis.lifeMonths, basis.periodIndex);
    const remaining = depreciable - storedCents(basis.accumulatedBefore);
    const result = schedule > remaining ? remaining : schedule;
    return { result: formatCents(result > 0n ? result : 0n),
      residual: formatCents(residual), scheduled: formatCents(schedule), remaining: formatCents(remaining),
      remainderPart: basis.lifeMonths, remainder: formatCents(depreciable % BigInt(basis.lifeMonths)) };
  }
  if (basis.rule === 'carryforward-natural-balance') {
    const total = basis.operands.reduce((n, operand) => n + storedCents(operand.natural) * BigInt(operand.sign), 0n);
    return { result: formatCents(total < 0n ? -total : total), signedResult: formatCents(total) };
  }
  return null;
}

export function replayMappedMoney(transform, values) {
  if (!['identity','sum','difference','product'].includes(transform) || !values.length) return null;
  const parts = values.map(value => {
    const match = /^(-?)(\d+)(?:\.(\d{1,6}))?$/.exec(String(value));
    if (!match) return null;
    const [,,integer,fraction=''] = match;
    return { n: BigInt(match[1]+integer+fraction), d: 10n ** BigInt(fraction.length) };
  });
  if (parts.some(part => part === null)) return null;
  let [total] = parts;
  for (const part of parts.slice(1)) {
    total = transform === 'product' ? { n: total.n * part.n, d: total.d * part.d }
      : { n: total.n * part.d + (transform === 'difference' ? -1n : 1n) * part.n * total.d, d: total.d * part.d };
  }
  return { result: formatCents(mulDivCents(100n, total.n, total.d)), operands: values.map(String),
    formula: { identity:'按原件金额取值',sum:'各原件金额相加',difference:'首个原件金额减其余金额',product:'实际原件取值相乘' }[transform],
    rounding:'ROUND_HALF_UP' };
}

function weight(value) {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(value));
  if (!match) return null;
  return BigInt(match[1] + (match[2] ?? '').padEnd(6, '0'));
}

// 源顺序为母金额、各分配基数。尾差只调整明确指定的一份。
export function replayProportionalAllocation(values, { part, remainderPart }) {
  const [amount, ...basis] = values;
  const weights = basis.map(weight);
  if (weights.length < 2 || weights.some(v => v === null)
      || ![part, remainderPart].every(n => Number.isInteger(n) && n > 0 && n <= weights.length)
      || !/^-?\d+(?:\.\d{1,2})?$/.test(String(amount))) return null;
  const divisor = weights.reduce((total, v) => total + v, 0n);
  if (divisor === 0n) return null;
  const original = storedCents(amount);
  const initial = weights.map(v => mulDivCents(original, v, divisor));
  const remainder = original - initial.reduce((total, v) => total + v, 0n);
  const amounts = initial.map((value, index) => value + (index === remainderPart - 1 ? remainder : 0n));
  return {
    formula: '母金额 × 本份基数 ÷ 全部基数之和',
    rounding: 'ROUND_HALF_UP', unit: 'CNY',
    original: formatCents(original), basis: basis.map(String), part, remainderPart,
    amounts: amounts.map(formatCents), allocated: formatCents(amounts.reduce((total, v) => total + v, 0n)),
    remainder: formatCents(remainder), result: formatCents(amounts[part - 1]),
  };
}