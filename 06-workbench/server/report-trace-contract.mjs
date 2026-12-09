
const id = { type: 'integer', minimum: 1 };
const period = { type: 'string', pattern: '^(?!0000)\\d{4}-(0[1-9]|1[0-2])$' };
const text = { type: 'string', minLength: 1, maxLength: 160 };
const version = { type: 'string', pattern: '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$' };

export const TRACE_FIELDS = [
  'voucher_date', 'period', 'word', 'number', 'status', 'kind', 'voucher_summary', 'created_at',
  'line_no', 'entry_id', 'code', 'account_code', 'account_name', 'summary', 'direction', 'amount', 'debit', 'credit', 'auxiliary',
];

export const REPORT_TRACE_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    accountSetId: id, action: { enum: ['cell', 'voucher_field'] },
    depth: { enum: ['explain', 'recalculate', 'verify'], description: '省略时只读基本结果。recalculate 用留存操作数复算。' },
    period, version, edition: { enum: ['monthly', 'quarterly'] },
    kind: { enum: ['balance-sheet', 'income-statement', 'cash-flow-statement'] },
    row: text, column: text,
    offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 25 },
    view: { enum: ['all', 'gaps'], description: 'gaps 只列出本次检查窗口内已定位的缺口，继续用 nextOffset 检查。' },
    voucherId: id, word: { ...text, maxLength: 32 }, number: id, voucherPeriod: period,
    lineNo: id, field: { enum: TRACE_FIELDS },
  },
  required: ['accountSetId', 'action'],
  oneOf: [
    {
      properties: { action: { const: 'cell' } }, required: ['period', 'kind', 'row', 'column'],
      not: { anyOf: ['voucherId','word','number','voucherPeriod','lineNo','field'].map(name => ({ required: [name] })) },
    },
    {
      properties: { action: { const: 'voucher_field' } }, required: ['lineNo', 'field'],
      allOf: [
        { oneOf: [{ required: ['voucherId'], not: { anyOf: [{ required: ['word'] }, { required: ['number'] }] } },
          { required: ['word', 'number'], not: { required: ['voucherId'] } }] },
        { not: { anyOf: ['edition','kind','row','column','limit','offset','view'].map(name => ({ required: [name] })) } },
      ],
    },
  ],
};