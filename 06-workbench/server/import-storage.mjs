// import-storage.mjs — 增量导入持久层：表结构、版本化迁移、迁移前备份、查询封装。
//
// 设计约束（LOCAL-01）：
// 1) 所有函数显式接收 DatabaseSync 句柄，本文件不 import db.mjs，避免与 db.mjs 形成
//    循环依赖（db.mjs 在启动时调用 ensureImportSchema 完成迁移）。
// 2) 任何新增持久表 / 迁移之前，必须先产生一次**可恢复的一致备份**。
//    VACUUM INTO 生成的单文件快照包含 WAL 中尚未 checkpoint 的已提交数据，
//    因此「旧库带未 checkpoint 的 WAL」也能得到一致备份；备份后立即用独立只读连接
//    执行 PRAGMA integrity_check 验证可恢复性，验证失败则拒绝迁移、保留原库。
//    每次版本升级都重新备份（失败重试也重新备份）；只有「启动时版本已达目标」才跳过备份，
//    因此绝不会复用原库又提交新业务之前的过期快照。
// 3) 迁移整体在一个事务内执行（含 schema_migrations / schema_backups 自身的建立与记录），
//    任一步失败即 ROLLBACK，原库业务表、schema 与版本记录都不变。备份文件在事务之外生成，
//    失败后作为孤儿文件保留（不登记），重试时重新生成一份新的。
// 4) 身份关系（产品口径：一家企业只需要一个账套，多企业批量处理 = 多个账套）：
//      import_enterprise_account_sets：规范企业身份 PK -> 唯一账套（account_set_id UNIQUE），
//        由数据库本身保证「一家企业一个账套」且「一个账套只属一家企业」；
//      import_source_bindings：某来源已显式登记过该企业（同企业可来自多个来源，但都指向同一账套）。
//    不同来源（source.system）不构成第二家企业，只构成同一企业的来源证据。
// 5) 这里只放「导入所需」的最小审计：批次结果（import_batches）、逐张来源追踪
//    （import_voucher_sources）与批次→逐张来源凭证关联（import_batch_vouchers，去重命中也留痕）。
//    完整审计 / 留痕见后续 LOCAL06。
import { join } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { assertRestoreWritable } from './local-restore-control.mjs';
import { tableExists, schemaVersion, IMPORT_SCHEMA_VERSION, nowIso, MIGRATIONS } from './import-migrations.mjs';

export { IMPORT_SCHEMA_VERSION, voucherFingerprint, persistedVoucherFingerprint, schemaVersion } from './import-migrations.mjs';

/** 本文件创建的持久对象（供自检 / 测试断言使用）。 */
export const IMPORT_TABLES = [
  "schema_migrations",
  "schema_backups",
  "import_enterprise_account_sets",
  "import_source_bindings",
  "import_batches",
  "import_voucher_sources",
  "import_batch_vouchers",
];

/** 只读自检：版本、已建对象、备份记录。 */
export function schemaState(db) {
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
    .all()
    .map((r) => r.name);
  const backups = tableExists(db, "schema_backups")
    ? db.prepare(`SELECT id, version, path, created_at, bytes, integrity, note FROM schema_backups ORDER BY id`).all()
    : [];
  return { version: schemaVersion(db), target: IMPORT_SCHEMA_VERSION, tables, backups };
}

/**
 * 生成一致性备份并验证可恢复性。
 * - VACUUM INTO 生成的是单文件完整快照（含 WAL 中已提交但未 checkpoint 的数据）；
 * - 立即另开只读连接执行 PRAGMA integrity_check，失败则抛 migration_backup_invalid，
 *   调用方据此拒绝迁移，原库不受影响。
 *
 * 注意：本函数**不**复用旧备份。旧实现只按 size>0 判断可复用，会在原库又有新业务提交后
 * 复用过期快照；现在每次真正需要迁移时都重新备份，只有「启动时版本已达目标」才跳过备份。
 */
function createBackup(db, dataDir, version) {
  const stamp = nowIso().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  // 目标文件已存在时 VACUUM INTO 会失败：按序号递推取一个未占用的名字，
  // 但绝不复用 / 覆盖既有备份文件。
  let path = join(dataDir, `workbench.db.pre-v${version}-${stamp}.bak`);
  for (let i = 2; existsSync(path) && i <= 20; i += 1) {
    path = join(dataDir, `workbench.db.pre-v${version}-${stamp}-${i}.bak`);
  }
  if (existsSync(path)) throw new Error(`migration_backup_exists:${path}`);
  db.prepare(`VACUUM INTO ?`).run(path);
  if (!existsSync(path)) throw new Error("migration_backup_missing");
  let integrity = "ok";
  const probe = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = probe.prepare(`PRAGMA integrity_check`).all();
    const values = rows.map((r) => String(Object.values(r)[0]));
    if (!values.length || values.some((v) => v.toLowerCase() !== "ok")) integrity = values.join(";") || "unknown";
    // 备份必须能读到既有业务表（证明不是空壳快照）。
    const legacy = ["account_sets", "vouchers", "voucher_entries"]
      .filter((name) => tableExists(probe, name));
    if (!legacy.length) integrity = "no_legacy_tables";
  } finally {
    probe.close();
  }
  const bytes = statSync(path).size;
  if (integrity !== "ok") {
    throw new Error(`migration_backup_invalid:${integrity}`);
  }
  return { path, bytes, integrity };
}

/**
 * 确保导入所需的表 / 版本存在。
 * 顺序（重要）：先产生一致备份，再把「新增结构 + 备份记录 + 迁移记录」放进同一个事务。
 * 因此备份文件里没有本次新增的 schema；失败回滚后原库 schema / 业务数据都不变。
 *
 * 返回 { migrated, from, to, backup, reusedBackup }；失败时抛 migration_failed 且原库不变。
 */
export function ensureImportSchema(db, { dataDir, targetVersion = IMPORT_SCHEMA_VERSION } = {}) {
  assertRestoreWritable(db);
  if (!dataDir) throw new Error("migration_data_dir_required");
  if (!Number.isInteger(targetVersion) || targetVersion < 1 || targetVersion > IMPORT_SCHEMA_VERSION) {
    throw new Error(`migration_target_invalid:${targetVersion}`);
  }
  const from = schemaVersion(db);
  if (from >= targetVersion) {
    return { migrated: false, from, to: from, backup: null, reusedBackup: false };
  }

  // ---- 迁移前最小备份条件：每次真正升级都重新备份（绝不复用可能过期的旧快照） ----
  const backup = createBackup(db, dataDir, targetVersion);

  // ---- 迁移本身：单事务；新增结构在备份之后创建；失败即回滚 ----
  db.exec("BEGIN IMMEDIATE");
  try {
    // 版本记录表与备份记录表也属于「新增结构」，必须在本事务内建立，
    // 这样备份文件保持迁移前结构，失败回滚也不会遗留半截版本记录。
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
               version INTEGER PRIMARY KEY,
               applied_at TEXT NOT NULL,
               note TEXT
             )`);
    db.exec(`CREATE TABLE IF NOT EXISTS schema_backups (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               version INTEGER NOT NULL,
               path TEXT NOT NULL,
               created_at TEXT NOT NULL,
               bytes INTEGER,
               integrity TEXT NOT NULL DEFAULT 'ok',
               note TEXT
             )`);
    const info = db
      .prepare(`INSERT INTO schema_backups (version, path, created_at, bytes, integrity, note)
                VALUES (?,?,?,?,?,?)`)
      .run(targetVersion, backup.path, nowIso(), backup.bytes, backup.integrity, "pre-migration");
    const backupRecord = {
      id: Number(info.lastInsertRowid), version: targetVersion, path: backup.path, bytes: backup.bytes,
    };

    for (const migration of MIGRATIONS) {
      if (migration.version <= from || migration.version > targetVersion) continue;
      for (const step of migration.steps) {
        if (typeof step === "function") step(db);
        else db.exec(step);
      }
      db.prepare(`INSERT INTO schema_migrations (version, applied_at, note) VALUES (?,?,?)`)
        .run(migration.version, nowIso(), migration.note);
    }
    db.exec("COMMIT");
    return { migrated: true, from, to: targetVersion, backup: backupRecord, reusedBackup: false };
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* 回滚失败时仍抛出原始错误 */ }
    const err = new Error("migration_failed");
    err.cause = e;
    err.details = { from, to: targetVersion, backupPath: backup?.path ?? null, reason: e?.message || String(e) };
    throw err;
  }
}

export { upgradeRestoreImportSchema } from './local-backup.mjs';

// ------------------------------------------------------------------ 规范企业身份 -> 账套
export function getEnterpriseAccountSet(db, enterpriseKey) {
  return db
    .prepare(`SELECT * FROM import_enterprise_account_sets WHERE enterprise_key=?`)
    .get(enterpriseKey) || null;
}

export function getAccountSetEnterprise(db, accountSetId) {
  return db
    .prepare(`SELECT * FROM import_enterprise_account_sets WHERE account_set_id=?`)
    .get(accountSetId) || null;
}

export function insertEnterpriseAccountSet(db, {
  enterpriseKey, enterpriseName = "", accountSetId, boundBy = "import",
}) {
  assertRestoreWritable(db);
  db.prepare(`INSERT INTO import_enterprise_account_sets
                (enterprise_key, enterprise_name, account_set_id, bound_at, bound_by)
              VALUES (?,?,?,?,?)`)
    .run(enterpriseKey, enterpriseName, accountSetId, nowIso(), boundBy);
}

// ------------------------------------------------------------------ 来源证据（同企业可多来源）
export function getSourceBinding(db, sourceSystem, enterpriseKey) {
  return db
    .prepare(`SELECT b.source_system, b.enterprise_key, b.enterprise_name, b.bound_at, b.bound_by,
                     c.account_set_id, c.enterprise_name AS canonical_name
                FROM import_source_bindings b
                JOIN import_enterprise_account_sets c ON c.enterprise_key = b.enterprise_key
               WHERE b.source_system=? AND b.enterprise_key=?`)
    .get(sourceSystem, enterpriseKey) || null;
}

export function listSourceBindingsForEnterprise(db, enterpriseKey) {
  return db
    .prepare(`SELECT b.source_system, b.enterprise_key, b.enterprise_name, b.bound_at, b.bound_by,
                     c.account_set_id
                FROM import_source_bindings b
                JOIN import_enterprise_account_sets c ON c.enterprise_key = b.enterprise_key
               WHERE b.enterprise_key=? ORDER BY b.id`)
    .all(enterpriseKey);
}

export function listSourceBindingsForAccountSet(db, accountSetId) {
  return db
    .prepare(`SELECT b.source_system, b.enterprise_key, b.enterprise_name, b.bound_at, b.bound_by,
                     c.account_set_id
                FROM import_source_bindings b
                JOIN import_enterprise_account_sets c ON c.enterprise_key = b.enterprise_key
               WHERE c.account_set_id=? ORDER BY b.id`)
    .all(accountSetId);
}

export function insertSourceBinding(db, {
  sourceSystem, enterpriseKey, enterpriseName = "", boundBy = "import",
}) {
  assertRestoreWritable(db);
  db.prepare(`INSERT INTO import_source_bindings
                (source_system, enterprise_key, enterprise_name, bound_at, bound_by)
              VALUES (?,?,?,?,?)`)
    .run(sourceSystem, enterpriseKey, enterpriseName, nowIso(), boundBy);
}

// ------------------------------------------------------------------ 批次
export function getBatch(db, batchId) {
  return db.prepare(`SELECT * FROM import_batches WHERE batch_id=?`).get(batchId) || null;
}

export function markBatchCompleted(db, {
  batchId, sourceSystem, enterpriseKey, mode, accountSetId, contentFingerprint, result,
}) {
  assertRestoreWritable(db);
  db.prepare(`INSERT INTO import_batches
                (batch_id, source_system, enterprise_key, mode, account_set_id, content_fingerprint,
                 status, attempts, created_at, updated_at, result_json, error_code, error_message)
              VALUES (?,?,?,?,?,?,'completed',1,?,?,?,NULL,NULL)
              ON CONFLICT(batch_id) DO UPDATE SET
                status='completed',
                account_set_id=excluded.account_set_id,
                content_fingerprint=excluded.content_fingerprint,
                updated_at=excluded.updated_at,
                attempts=import_batches.attempts + 1,
                result_json=excluded.result_json,
                error_code=NULL,
                error_message=NULL`)
    .run(batchId, sourceSystem, enterpriseKey, mode, accountSetId ?? null, contentFingerprint,
      nowIso(), nowIso(), JSON.stringify(result ?? {}));
}

/**
 * 记录失败批次（事务回滚之后单独写入，仅审计用途，不含业务状态）。
 * 不吞原始错误：调用方在 catch 中调用本函数后必须重新抛出原错误。
 *
 * 已完成的批次永远不能被失败审计覆写：ON CONFLICT 的 UPDATE 带 status<>'completed' 条件，
 * 对已完成批次整条更新不生效（保留 completed / 原结果）。
 */
export function markBatchFailed(db, {
  batchId, sourceSystem, enterpriseKey, mode, accountSetId, contentFingerprint, errorCode, errorMessage,
}) {
  assertRestoreWritable(db);
  db.prepare(`INSERT INTO import_batches
                (batch_id, source_system, enterprise_key, mode, account_set_id, content_fingerprint,
                 status, attempts, created_at, updated_at, result_json, error_code, error_message)
              VALUES (?,?,?,?,?,?,'failed',1,?,?,'{}',?,?)
              ON CONFLICT(batch_id) DO UPDATE SET
                status='failed',
                updated_at=excluded.updated_at,
                attempts=import_batches.attempts + 1,
                error_code=excluded.error_code,
                error_message=excluded.error_message
              WHERE import_batches.status <> 'completed'`)
    .run(batchId, sourceSystem, enterpriseKey, mode, accountSetId ?? null, contentFingerprint,
      nowIso(), nowIso(), String(errorCode ?? "").slice(0, 200), String(errorMessage ?? "").slice(0, 2000));
}

// ------------------------------------------------------------------ 来源凭证
export function getVoucherSource(db, sourceSystem, enterpriseKey, sourceVoucherId) {
  return db
    .prepare(`SELECT * FROM import_voucher_sources
               WHERE source_system=? AND enterprise_key=? AND source_voucher_id=?`)
    .get(sourceSystem, enterpriseKey, sourceVoucherId) || null;
}

export function insertVoucherSource(db, {
  sourceSystem, enterpriseKey, sourceVoucherId, accountSetId, voucherId,
  contentFingerprint, voucherFingerprint: voucherFp, batchId,
}) {
  assertRestoreWritable(db);
  db.prepare(`INSERT INTO import_voucher_sources
                (source_system, enterprise_key, source_voucher_id, account_set_id, voucher_id,
                 voucher_fingerprint, content_fingerprint, batch_id, created_at)
              VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(sourceSystem, enterpriseKey, sourceVoucherId, accountSetId, voucherId,
      voucherFp, contentFingerprint, batchId, nowIso());
}

export function listVoucherSourcesForBatch(db, batchId) {
  return db
    .prepare(`SELECT source_voucher_id, voucher_id, account_set_id, voucher_fingerprint,
                     content_fingerprint, created_at
                FROM import_voucher_sources WHERE batch_id=? ORDER BY id`)
    .all(batchId);
}

/** 记录「本批次处理了哪张来源凭证、是新建还是去重」；只存关联，不复制来源凭证 / 凭证。 */
export function insertBatchVoucher(db, {
  batchId, sourceSystem, enterpriseKey, sourceVoucherId, accountSetId, voucherId,
  contentFingerprint, action,
}) {
  assertRestoreWritable(db);
  db.prepare(`INSERT INTO import_batch_vouchers
                (batch_id, source_system, enterprise_key, source_voucher_id, account_set_id,
                 voucher_id, content_fingerprint, action, created_at)
              VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(batchId, sourceSystem, enterpriseKey, sourceVoucherId, accountSetId,
      voucherId, contentFingerprint, action, nowIso());
}

/** 只读：某批次处理的逐张来源凭证（含去重命中项），按插入顺序。 */
export function listBatchVouchers(db, batchId) {
  return db
    .prepare(`SELECT batch_id, source_system, enterprise_key, source_voucher_id, account_set_id,
                     voucher_id, content_fingerprint, action, created_at
                FROM import_batch_vouchers WHERE batch_id=? ORDER BY id`)
    .all(batchId);
}

export function listVoucherSourcesForAccountSet(db, sourceSystem, enterpriseKey, accountSetId) {
  return db
    .prepare(`SELECT source_voucher_id, voucher_id, voucher_fingerprint, content_fingerprint,
                     batch_id, created_at
                FROM import_voucher_sources
               WHERE source_system=? AND enterprise_key=? AND account_set_id=?
               ORDER BY id`)
    .all(sourceSystem, enterpriseKey, accountSetId);
}
