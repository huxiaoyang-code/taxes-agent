
import { readTraceCell, readTraceOriginal, readTraceVoucher } from './report-trace-query.mjs';
import { traceGrid, traceVersion, traceVersions, withReportTraceTransaction } from './report-trace-storage.mjs';

const allowed = {
  versions: ['period', 'edition', 'kind'],
  grid: ['period', 'edition', 'kind', 'version'],
  cell: ['period', 'edition', 'kind', 'version', 'row', 'column', 'offset', 'limit', 'view'],
  field: ['version', 'voucherId', 'lineNo', 'entryId', 'field'],
  voucher: ['version', 'voucherId', 'word', 'number', 'voucherPeriod'],
  original: ['version', 'originalId', 'open'],
};
const integer = new Set(['voucherId', 'number', 'lineNo', 'entryId', 'offset', 'limit']);
const originalMime = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  csv: 'text/plain; charset=utf-8', json: 'text/plain; charset=utf-8',
};

export function serveReportTrace({ req, res, url, db, sendJson, attachmentName }) {
  const route = /^\/api\/account-sets\/(\d+)\/report-trace\/(versions|grid|cell|voucher|original|field)$/.exec(url.pathname);
  if (!route) return false;
  const [, id, action] = route, accountSetId = Number(id);
  if (req.method !== 'GET') {
    res.setHeader('allow', 'GET');
    sendJson(res, 405, { error: 'method_not_allowed' });
    return true;
  }
  const options = {};
  for (const [key, value] of url.searchParams) {
    if (!allowed[action].includes(key) || Object.hasOwn(options, key) || value.length > 200
        || integer.has(key) && !/^\d+$/.test(value)) {
      sendJson(res, 400, { error: 'report_trace_query_invalid' });
      return true;
    }
    options[key] = integer.has(key) ? Number(value) : value;
  }
  try {
    const result = withReportTraceTransaction(db, () => {
      if (action === 'versions') return traceVersions(db, accountSetId, options);
      if (action === 'grid') {
        const record = traceVersion(db, accountSetId, options);
        if (!record) throw Object.assign(new Error('report_trace_version_not_found'), { code: 'report_trace_version_not_found' });
        return traceGrid(record);
      }
      if (action === 'cell') return readTraceCell(db, accountSetId, options);
      if (action === 'voucher') return readTraceVoucher(db, accountSetId, options);
      if (action === 'field') {
        if (!options.voucherId || !options.lineNo || !options.field) {
          throw Object.assign(new Error('report_trace_field_invalid'), { code: 'report_trace_field_invalid' });
        }
        const { voucher, ...detail } = readTraceVoucher(db, accountSetId, { ...options, depth: 'explain' });
        const { summary, ...identity } = voucher;
        return { ...detail, voucher: identity };
      }
      return readTraceOriginal(db, accountSetId, { ...options, open: options.open === '1' });
    });
    if (result.bytes) {
      const mime = originalMime[result.format];
      res.writeHead(200, {
        'content-type': mime ?? 'application/octet-stream', 'content-length': result.bytes.length,
        'content-disposition': mime ? attachmentName(result.fileName).replace(/^attachment/, 'inline') : attachmentName(result.fileName),
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'same-origin',
      });
      res.end(result.bytes);
    } else sendJson(res, 200, result);
  } catch (error) {
    const code = error.code;
    const safe = /^(report_trace_[a-z_]+|account_set_not_found|voucher_not_found)$/.test(code ?? '');
    const status = !safe ? 500 : code.endsWith('_not_found') ? 404 : code.endsWith('_unavailable') ? 410 : 400;
    sendJson(res, status, { error: safe ? code : 'report_trace_failed' });
  }
  return true;
}