import { parseCsv } from './csv-rows.mjs';

export const LEGACY_IMPORT_SLOTS = ['meta','accounts','openings','vouchers'];

const messages = {
  legacy_import_csv_invalid: '旧账资料应提供与所选资料槽相符的 CSV。',
  legacy_import_json_invalid: '请提供有效的 UTF-8 旧账 JSON 文件。',
  legacy_import_input_conflict: '旧账导入只能提供一种业务资料输入。',
  source_read_plan_import_unavailable: '当前旧账导入需要原格式 CSV，请选择账务 CSV 文件。',
};

export class LegacyImportInputError extends Error {
  constructor(code, slot) {
    super(messages[code]);
    this.code = code;
    if (slot) this.details = { slot };
  }
}

function assertCsvContent(text, slot) {
  if (typeof text !== 'string' || text.includes('\0')) throw new LegacyImportInputError('legacy_import_csv_invalid',slot);
  const input = text.trimStart();
  if (input[0] !== '{' && input[0] !== '[') return;
  let value;
  try { value = JSON.parse(input); } catch { return; }
  const plan = typeof value?.kind === 'string' && /^legacy-(?:meta|accounts|openings|vouchers)$/u.test(value.kind)
    && Object.hasOwn(value,'sourceSha256');
  throw new LegacyImportInputError(plan ? 'source_read_plan_import_unavailable' : 'legacy_import_csv_invalid',slot);
}

export function decodeLegacyImportCsv(bytes, encoding, slot) {
  // 按默认 UTF-8 固定的计划，不能通过指定其他账务编码躲过内容检查。
  if (encoding !== 'utf-8') {
    const probe = bytes.toString('utf8').trimStart();
    if (!probe.includes('\0') && (probe[0] === '{' || probe[0] === '[')) assertCsvContent(probe,slot);
  }
  let text;
  try { text = new TextDecoder(encoding,{fatal:true}).decode(bytes); }
  catch { throw new LegacyImportInputError('legacy_import_csv_invalid',slot); }
  return text;
}

export function readLegacyImportCsv(text, slot, lineNumbers) {
  assertCsvContent(text,slot);
  try { return parseCsv(text,lineNumbers,{strict:true}); }
  catch { throw new LegacyImportInputError('legacy_import_csv_invalid',slot); }
}

export function assertLegacyImportSlots(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !LEGACY_IMPORT_SLOTS.includes(key))) {
    throw new LegacyImportInputError('legacy_import_csv_invalid');
  }
}

export function decodeLegacyImportBytes(base64, errorCode, slot) {
  if (typeof base64 !== 'string') throw new LegacyImportInputError(errorCode, slot);
  const value = base64.replace(/[\t\r\n ]+/gu,'').replaceAll('-','+').replaceAll('_','/');
  const bytes = Buffer.from(value,'base64'), canonical = bytes.toString('base64');
  if (value !== canonical && value !== canonical.replace(/=+$/u,'')) throw new LegacyImportInputError(errorCode, slot);
  return bytes;
}

export function decodeLegacyImportFiles(files = {}, encoding = 'utf-8', onFile) {
  assertLegacyImportSlots(files);
  const texts = {};
  for (const [slot,base64] of Object.entries(files)) {
    if (base64 == null) continue;
    const bytes = decodeLegacyImportBytes(base64, 'legacy_import_csv_invalid', slot);
    texts[slot] = decodeLegacyImportCsv(bytes,encoding,slot);
    onFile?.(slot, bytes);
  }
  return texts;
}
