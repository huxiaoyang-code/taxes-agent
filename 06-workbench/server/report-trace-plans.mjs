
import { STATEMENT_TITLES, minor } from './report-trace-storage.mjs';
import { firstAvailableQuarterMonth, SMALL_CASH_FLOW_ITEMS } from './quarter-cash-flow.mjs';

export function mergeAccountCoefficients(terms) {
  const result = new Map();
  for (const [weights, sign] of terms) {
    for (const [code, coefficient] of Object.entries(weights ?? {})) {
      result.set(code, (result.get(code) ?? 0) + sign * coefficient);
    }
  }
  return Object.fromEntries([...result].filter(([, coefficient]) => coefficient !== 0));
}

export function statementObserver(statement) {
  const selected = new Map(), rules = new Map();
  return {
    record(code, rowId, reclassification) {
      if (!selected.has(rowId)) selected.set(rowId, []);
      selected.get(rowId).push({ code, reclassification });
    },
    result() {
      for (const row of statement.rows) {
        const { rowId, kind, natural, terms } = row;
        const inputs = selected.get(rowId) ?? [];
        const sign = kind === 'unclosed-profit' || natural === 'credit' ? -1 : 1;
        const accounts = terms ? mergeAccountCoefficients(terms.map(term => [rules.get(term.rowId).accounts, term.sign]))
          : Object.fromEntries(inputs.map(input => [input.code, sign]));
        const reclassifications = terms ? terms.flatMap(term => rules.get(term.rowId).reclassifications)
          : inputs.filter(input => input.reclassification).map(input => ({ accountCode: input.code, ...input.reclassification, toRowId: rowId }));
        rules.set(rowId, { accounts, reclassifications, rule: { rowId, kind, natural, terms, reclassifications } });
      }
      return Object.fromEntries(rules);
    },
  };
}

export function createReportTraceObserver(storeFlow) {
  return {
    balance: new Map(), income: new Map(), cash: new Map(), flowKeys: new Map(),
    recordFlow(period, category, code, item) {
      if (this.cash.has(period)) return;
      const key = category + ':' + code;
      if (!this.flowKeys.has(period)) this.flowKeys.set(period, new Set());
      this.flowKeys.get(period).add(key);
      storeFlow?.(key, period, item);
    },
  };
}

export const weightsOf = (codes, sign = 1) => Object.fromEntries(codes.map(code => [code, sign]));
export const traceRange = (accounts, from, to, { opening = false, excludeCarry = false, axis = 'net' } = {}) =>
  ({ accounts, from, to, opening, excludeCarry, axis });
const sourcePeriod = (from, to, includesOpening = false) => ({ from, to, includesOpening });
const previous = period => period.endsWith('-01') ? (Number(period.slice(0, 4)) - 1).toString().padStart(4, '0') + '-12'
  : period.slice(0, 5) + String(Number(period.slice(5)) - 1).padStart(2, '0');
const closing = (accounts, from, to) => traceRange(accounts, from, to, { opening: true });
const income = (recipe, from, to) => traceRange(recipe?.accounts ?? {}, from, to, { excludeCarry: true });
const value = (amount, ranges, windows, rule = {}, gaps = [], unresolved = false) =>
  ({ reportMinor: minor(amount), ranges, sourcePeriods: windows, rule, gaps, unresolved });
const diagnostics = report => (report?.reportStatus?.diagnostics ?? []).filter(d => !['legacy_profile_compatibility'].includes(d.code));

const columnsFor = (...pairs) => pairs.map(([key, label]) => ({ key, label }));
const versionOf = report => ({ profileId: report.accountingContext.profileId, mappingVersion: report.accountingContext.reportMappingVersion });

function balanceCell(amount, rule, start, through, gaps = []) {
  return value(amount, [closing(rule?.accounts ?? {}, start, through)], [sourcePeriod(start, through, true)], rule?.rule, gaps);
}
function incomeCell(amount, rule, from, to, gaps = []) {
  return value(amount, [income(rule, from, to)], [sourcePeriod(from, to)], rule?.rule, gaps);
}
const cashKinds = { operating: '经营活动', investing: '投资活动', financing: '筹资活动' };
const indirectKeys = {
  '加_折旧与摊销': 'depreciation', '减_经营性应收的增加': 'receivables',
  '减_存货的增加': 'inventory', '加_经营性应付的增加': 'payables',
};
const cashRowKey = (category, code) => category + ':' + code;
function monthlyCashRows(report, trace, start, year, p) {
  const d = report.data, rows = [];
  const forRange = (from, through) => [...trace.cash.keys()].filter(period => period >= from && period <= through).sort();
  const cashCodes = trace.cash.get(p).cash;
  const flow = (criteria, months, from, to) => {
    const keys = [...new Set(months.flatMap(m => [...(trace.flowKeys.get(m) ?? [])]))].filter(criteria);
    return traceRange(weightsOf(keys), from, to, { axis: 'cash' });
  };
  const windows = [['current', p, d], ['ytd', year, d.ytd]];
  const push = (id, label, get, plan) => rows.push({
    id, label, cells: Object.fromEntries(windows.map(([key, from, data]) => {
      const months = forRange(from, p);
      const { ranges, periods = [sourcePeriod(from, p)], ruled = data.method, withGaps = false } = plan(months, from);
      return [key, value(get(data), ranges, periods, { method: ruled, ...versionOf(report) }, withGaps ? diagnostics(data) : [])];
    })),
  });
  for (const [category, label] of Object.entries(cashKinds)) {
    const codes = new Map([...d[category], ...d.ytd[category]].map(line => [line.code, line.name]));
    for (const [code, name] of [...codes].sort(([a], [b]) => a.localeCompare(b))) {
      const key = cashRowKey(category, code);
      push(key, name, data => data[category].find(line => line.code === code)?.value ?? 0,
        (months, from) => ({ ranges: [flow(k => k === key, months, from, p)], withGaps: true }));
    }
    push('subtotal:' + category, label + '净额', data => data.totals[category],
      (months, from) => ({ ranges: [flow(key => key.startsWith(category + ':'), months, from, p)], withGaps: true }));
  }
  push('net_increase', '现金净增加额', data => data.totals.net_increase,
    (months, from) => ({ ranges: [flow(() => true, months, from, p)], withGaps: true }));
  push('cash:begin', '现金期初余额', data => data.cash.begin,
    (months, from) => ({ ranges: [closing(cashCodes, start, previous(from))], periods: [sourcePeriod(start, previous(from), true)], ruled: '期初及起始期间之前的已过账现金净额' }));
  push('cash:end', '现金期末余额', data => data.cash.end,
    () => ({ ranges: [closing(cashCodes, start, p)], periods: [sourcePeriod(start, p, true)], ruled: '期初及截至期末的已过账现金净额' }));
  push('cash:change', '现金余额变动', data => data.cash.change,
    (months, from) => ({ ranges: [traceRange(cashCodes, from, p)], ruled: '现金期末余额减期初余额' }));
  for (const key of Object.keys(d.supplement_indirect)) {
    push('indirect:' + key, key.replace(/_/g, '：'), data => data.supplement_indirect[key], (months, from) => {
      if (key === '净利润') return { ranges: months.map(m => income(trace.cash.get(m).earnings, m, m)), ruled: '各月利润表净利润汇总' };
      if (key === '经营活动产生的现金流量净额') {
        return { ranges: [flow(k => k.startsWith('operating:'), months, from, p)], withGaps: true };
      }
      const mode = indirectKeys[key];
      const axis = mode === 'depreciation' ? 'credit' : 'net';
      return { ranges: months.map(m => traceRange(trace.cash.get(m)[mode], m, m, { axis, excludeCarry: axis === 'credit' })),
        ruled: axis === 'credit' ? '累计折旧与累计摊销科目贷方发生分' : '科目期末自然余额减期初余额' };
    });
  }
  return rows;
}

export function monthlyTraceSheet(report, trace) {
  const { kind, period, accountSet, data } = report;
  const start = accountSet.startPeriod, year = report.scope.yearStart.slice(0, 7), form = versionOf(report);
  let columns, rows;
  if (kind === 'balance-sheet') {
    const opening = trace.balance.get(previous(period)), closingPlan = trace.balance.get(period);
    columns = columnsFor(['opening', '期间期初'], ['closing', '期末']);
    const before = new Map([...data.opening.assets, ...data.opening.liabilities].map(row => [row.id ?? row.label, row.value]));
    rows = [...data.assets, ...data.liabilities].map(row => {
      const id = row.id ?? row.label;
      return { id, label: row.label, cells: {
        opening: balanceCell(before.get(id) ?? null, opening?.[id], start, previous(period), diagnostics(data.opening)),
        closing: balanceCell(row.value, closingPlan?.[id], start, period, diagnostics(data)),
      } };
    });
  } else if (kind === 'income-statement') {
    columns = columnsFor(['current', '本期发生'], ['ytd', '本年累计']);
    const lines = data.rows.current.length ? data.rows.current.map(line => ({ ...line, value: line.valueMinor / 100 }))
      : Object.entries(data.current).map(([key, amount]) => ({ id: key, label: key, value: amount }));
    const ytd = data.rows.ytd.length ? Object.fromEntries(data.rows.ytd.map(line => [line.id, line.valueMinor / 100])) : data.ytd;
    const plan = trace.income.get(period);
    rows = lines.map(({ id, label, value: amount }) => ({ id, label, cells: {
      current: incomeCell(amount, plan?.current[id], period, period, data.unresolvedAmounts.current),
      ytd: incomeCell(ytd[id] ?? null, plan?.ytd[id], year, period, data.unresolvedAmounts.ytd),
    } }));
  } else {
    columns = columnsFor(['current', '本期发生'], ['ytd', '本年累计']);
    rows = monthlyCashRows(report, trace, start, year, period);
  }
  return { kind, title: STATEMENT_TITLES[kind], form, columns, rows };
}

export function quarterTraceSheets(bundle, monthly, cashCodes) {
  const { periods, cashFlow } = bundle, [first] = periods, last = periods.at(-1), start = bundle.accountSet.start_period;
  const out = [];
  const monthSheets = kind => periods.map(period => monthly[period]?.find(sheet => sheet.kind === kind));
  const hasMissing = bundle.months.some(month => month.missing);
  const openingIndex = periods.indexOf(firstAvailableQuarterMonth(bundle.months)?.period);
  for (const [kind, title] of Object.entries(STATEMENT_TITLES)) {
    const table = bundle.sheets.find(sheet => sheet.name === title);
    const base = monthSheets(kind);
    const monthColumns = columnsFor(...periods.map((p, i) => [p, kind === 'balance-sheet' ? table.columns[i + 2] : table.columns[i + (kind === 'cash-flow-statement' ? 2 : 1)]]));
    const columns = kind === 'balance-sheet' ? [...columnsFor(['opening', '季度期初']), ...monthColumns]
      : [...monthColumns, ...columnsFor(['quarter', '季度累计'])];
    const form = base.find(Boolean)?.form ?? { profileId: 'small-2011-basic-v1' };
    const rows = table.rows.map((displayRow, index) => {
      if (kind !== 'cash-flow-statement') {
        const monthlyRows = base.map(sheet => sheet?.rows[index]);
        const layout = monthlyRows.find(Boolean);
        const id = layout.id, label = displayRow[0];
        const unknownCell = period => value(null, [], [sourcePeriod(period, period)], {}, ['period_missing'], true);
        const cells = Object.fromEntries(periods.map((p, i) => {
          const original = displayRow[i + (kind === 'balance-sheet' ? 2 : 1)];
          const source = monthlyRows[i]?.cells[kind === 'balance-sheet' ? 'closing' : 'current'];
          return [p, source ? { ...source, reportMinor: minor(original) } : unknownCell(p)];
        }));
        if (kind === 'balance-sheet') {
          const source = monthlyRows[openingIndex]?.cells.opening;
          cells.opening = source ? { ...source, reportMinor: minor(displayRow[1]) } : unknownCell(first);
        } else {
          const values = periods.map(p => cells[p]);
          cells.quarter = value(displayRow.at(-1), values.flatMap(c => c.ranges), [sourcePeriod(first, last)],
            { method: '逐月本期发生按原表项目合并', inputs: values.map(c => c.rule) },
            values.flatMap(c => c.gaps), hasMissing);
        }
        return { id, label, cells };
      }
      const [label, stage, category] = SMALL_CASH_FLOW_ITEMS[index];
      const key = 'line:' + (index + 1);
      const cashWindow = (from, to, scope, amount, missing) => {
        let ranges, windows = [sourcePeriod(from, to)];
        if (stage === 'begin' || stage === 'end') {
          const through = stage === 'begin' ? previous(from) : to;
          ranges = [closing(cashCodes, start, through)];
          windows = [sourcePeriod(start, through, true)];
        } else {
          const sources = [];
          for (const [i, [, direction, group]] of SMALL_CASH_FLOW_ITEMS.entries()) {
            if (i === index && ['in', 'out'].includes(direction)) sources.push(['quarter:line:' + (i + 1), 1]);
            if ((stage === 'net' || stage === 'total' && group === category) && ['in', 'out'].includes(direction)) {
              sources.push(['quarter:line:' + (i + 1), direction === 'in' ? 1 : -1]);
            }
          }
          ranges = [traceRange(Object.fromEntries(sources), from, to, { axis: 'cash' })];
        }
        const gaps = missing ? ['period_missing'] : scope?.complete === false && stage !== 'begin' && stage !== 'end' ? ['cash_flow_classification_missing'] : [];
        return value(amount, ranges, windows, { method: cashFlow.method, ruleSource: cashFlow.ruleSource }, gaps, missing);
      };
      return { id: key, label, cells: {
        ...Object.fromEntries(periods.map((p, i) => [p,
          cashWindow(p, p, cashFlow.months[i], displayRow[i + 2], cashFlow.months[i].missing === true)])),
        quarter: cashWindow(first, last, cashFlow.quarter, displayRow[5], hasMissing),
      } };
    });
    out.push({ kind, title, form, columns, rows });
  }
  return out;
}