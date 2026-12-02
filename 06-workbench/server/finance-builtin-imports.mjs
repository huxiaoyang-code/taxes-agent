import { canonicalEnterpriseKey, normalizeEnterpriseIdentity } from './enterprise-identity.mjs';
import { getAccountSetEnterprise, getBatch, getEnterpriseAccountSet } from './import-storage.mjs';

const importTools = new Set(['account_set_create', 'legacy_book_import', 'book_import_incremental']);
const firstImports = new WeakMap();

export function canRunBuiltinImport(name) {
  return importTools.has(name);
}

function reject(code = 'finance_memory_session_conflict') {
  throw Object.assign(new Error(code), {code});
}

function enterpriseKey(identity) {
  return canonicalEnterpriseKey(identity?.enterpriseKey ?? identity?.enterprise_key);
}

export function assertImportArgumentsMatchOwner(name, args, owner) {
  if (!canRunBuiltinImport(name)) return;
  const identities = name === 'book_import_incremental' ? [args.enterprise, args.source] : [args.enterprise];
  for (const identity of identities) {
    const key = enterpriseKey(identity);
    if (key && key !== owner.enterpriseKey) reject();
  }
  if (name === 'book_import_incremental') {
    for (const raw of [args.accountSetId, args.account_set_id]) {
      if (typeof raw !== 'string' && typeof raw !== 'number') continue;
      const id = Number(raw);
      if (Number.isSafeInteger(id) && id > 0 && id !== owner.accountSetId) reject();
    }
  }
}

export function assertBuiltinImportScope(db, name, args, scope) {
  if (!canRunBuiltinImport(name)) return;
  const owner = scope ?? firstImports.get(db);
  if (owner) assertImportArgumentsMatchOwner(name, args, owner);
  if (name !== 'book_import_incremental') return;

  // 追加要由正式绑定的宿主执行；首次建账不向原请求补 accountSetId，以免把 create 变成 append。
  const target = args.accountSetId ?? args.account_set_id;
  const append = typeof args.mode === 'string' && args.mode.trim() === 'append';
  if (!scope && (append || (target != null && target !== ''))) {
    reject('finance_memory_session_required');
  }
  const rawBatch = args.batchId ?? args.batch_id;
  const batchId = typeof rawBatch === 'string' ? rawBatch.trim() : Number.isFinite(rawBatch) ? String(rawBatch) : '';
  if (!batchId) return;
  const batch = getBatch(db, batchId);
  if (!batch) return;
  const key = owner?.enterpriseKey ?? enterpriseKey(args.source);
  if (key && (batch.enterprise_key !== key ||
      (owner?.accountSetId && batch.account_set_id != null && batch.account_set_id !== owner.accountSetId))) reject();
}

// 未建账时没有账套编号。仅在显式建账期间占用本进程的企业选择，失败可修正后重试；
// 一旦真实账库登记了首本账套，此宿主到退出为止都只承认它。业务事务和操作号仍由原领域处理。
export async function withBuiltinImportScope(db, name, args, scope, run) {
  if (!canRunBuiltinImport(name)) return run();
  if (name === 'book_import_incremental' && args.dryRun === false) {
    // 首次追加也可能从新宿主发起。用已核实的同一连接在进入受限事务前登记原有入账依据。
    const {registerPostingDatabase} = await import('./posting-evidence-guard.mjs');
    registerPostingDatabase(db);
  }
  assertBuiltinImportScope(db, name, args, scope);
  if (scope || (name !== 'account_set_create' && args.dryRun !== false)) return run();

  let identity;
  try { identity = normalizeEnterpriseIdentity(name === 'book_import_incremental' ? args.source : args.enterprise); }
  catch { return run(); } // 缺失或无效的企业身份由原业务返回原错误。
  const key = identity.enterpriseKey;
  let owner = firstImports.get(db);
  if (!owner) {
    owner = {enterpriseKey:key, accountSetId:null, pending:0};
    firstImports.set(db, owner);
  }
  const previous = getEnterpriseAccountSet(db, key);
  owner.pending++;
  try {
    const result = await run();
    if (result?.ok && Number.isSafeInteger(result.accountSetId) && result.accountSetId > 0 &&
        getAccountSetEnterprise(db, result.accountSetId)?.enterprise_key === key) {
      owner.accountSetId = result.accountSetId;
    }
    return result;
  } finally {
    owner.pending--;
    // 即使业务已提交但投影失败，也按实际登记守住企业边界；不重试业务写入。
    if (!previous && !owner.accountSetId) owner.accountSetId = getEnterpriseAccountSet(db, key)?.account_set_id ?? null;
    if (!owner.pending && !owner.accountSetId) firstImports.delete(db);
  }
}
