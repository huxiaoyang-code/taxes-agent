import { spawnSync } from 'node:child_process';
import { pythonReader, windowsOcr } from './bank-statement-visual-runtime.mjs';

const formats = new Set(['.pdf', '.png', '.jpg', '.jpeg']);

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

// 原件只走本机管道，文件内容、路径和识别明细均不进入命令行或错误日志。
export function readBankVisualTables(bytes, extension, options = {}) {
  if (!formats.has(extension)) fail('bank_statement_format_unsupported');
  if (!Buffer.isBuffer(bytes) || !bytes.length) fail('bank_statement_document_invalid');
  if (bytes.length > 24 * 1024 * 1024) fail('bank_statement_source_too_large');
  const layout = { columns: options.columns ?? options.mapping?.columns, headerRow: options.headerRow };
  const python = process.env.FINANCE_PYTHON_PATH || (process.platform === 'win32' ? 'python' : 'python3');
  const result = spawnSync(python, ['-E', '-P', '-c', pythonReader, extension, windowsOcr], {
    input: Buffer.concat([Buffer.from(JSON.stringify(layout) + '\n'), bytes]),
    encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 120_000,
  });
  if (result.error?.code === 'ETIMEDOUT') fail('bank_statement_reader_timeout');
  if (result.error?.code === 'ENOBUFS') fail('bank_statement_document_too_complex');
  if (result.error || result.status !== 0) fail('bank_statement_reader_unavailable');
  let output;
  try { output = JSON.parse(result.stdout); } catch { fail('bank_statement_reader_unavailable'); }
  if (output.code) fail(output.code);
  if (!Array.isArray(output.tables) || !Array.isArray(output.issues)) fail('bank_statement_reader_unavailable');
  return output;
}
