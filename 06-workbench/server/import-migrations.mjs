// 各版导入结构的既有迁移定义及只读版本判定。

import { parseMoney, centsToNumber } from './money.mjs';
import { createHash } from 'node:crypto';

/** 本文件负责的 schema 版本。新增列 / 新增表必须新增 migration 并递增版本。 */
export const IMPORT_SCHEMA_VERSION = 5;

export const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------- 规范内容指纹
// 放在存储层：迁移时要用它给历史来源登记回填「落库后指纹」，避免与领域层循环依赖。
// 金额统一按分归一化（ROUND_HALF_UP），与领域层写入口径一致，不用浮点乘法。
const money2 = (value) => {
  const parsed = parseMoney(value, { allowNegative: true, label: "金额" });
  if (!parsed.ok) throw new Error(`money_invalid:${parsed.code}`);
  return centsToNumber(parsed.cents);
};

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * 来源内容指纹：只包含确定性的业务字段，金额取 2 位小数。
 * 自动取号的凭证（number 缺省）指纹里 number 记为 null，同批重试不会因自动编号变化被误判为修订。
 */
export function voucherFingerprint(v = {}) {
  const period = String(v.period ?? "");
  return sha256(JSON.stringify({
    period,
    date: v.date || `${period}-01`,
    word: v.word || "记",
    number: typeof v.number === "number" ? v.number : null,
    summary: v.summary || "",
    entries: (Array.isArray(v.entries) ? v.entries : []).map((e) => [
      String(e.code ?? ""), money2(e.debit), money2(e.credit), String(e.summary ?? ""),
    ]),
  }));
}

/**
 * 落库后凭证指纹：用数据库里的实际凭证（含自动分配的凭证号 / 分录摘要默认值）计算，
 * 用于核验「登记的来源凭证」与「当前本机凭证」是否仍是同一张、内容未被修改。
 */
export function persistedVoucherFingerprint(v = {}, entries = []) {
  return voucherFingerprint({
    period: v.period,
    date: v.voucher_date,
    word: v.word,
    number: typeof v.number === "number" ? v.number : null,
    summary: v.summary ?? "",
    entries: (Array.isArray(entries) ? entries : []).map((e) => ({
      code: e.code, debit: e.debit, credit: e.credit, summary: e.summary ?? "",
    })),
  });
}

// ---------------------------------------------------------------- 数据库结构 v1
const V1_STATEMENTS = [
  // ---- 迁移记录与备份记录（最小版本化 / 回退依据）----
  `CREATE TABLE IF NOT EXISTS schema_migrations (
     version INTEGER PRIMARY KEY,
     applied_at TEXT NOT NULL,
     note TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS schema_backups (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     version INTEGER NOT NULL,
     path TEXT NOT NULL,
     created_at TEXT NOT NULL,
     bytes INTEGER,
     integrity TEXT NOT NULL DEFAULT 'ok',
     note TEXT
   )`,

  // ---- 来源身份绑定（v1：按来源系统隔离；v2 起改为来源证据 + 规范企业->账套唯一关系）----
  `CREATE TABLE IF NOT EXISTS import_source_bindings (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     source_system TEXT NOT NULL,
     enterprise_key TEXT NOT NULL,
     enterprise_name TEXT NOT NULL DEFAULT '',
     account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,
     bound_at TEXT NOT NULL,
     bound_by TEXT NOT NULL DEFAULT 'import',
     UNIQUE (source_system, enterprise_key, account_set_id)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_import_bindings_set
     ON import_source_bindings (source_system, account_set_id)`,
  `CREATE INDEX IF NOT EXISTS idx_import_bindings_enterprise
     ON import_source_bindings (source_system, enterprise_key)`,

  // ---- 批次：稳定批次 ID + 规范内容指纹 + 结果 ----
  `CREATE TABLE IF NOT EXISTS import_batches (
     batch_id TEXT PRIMARY KEY,
     source_system TEXT NOT NULL,
     enterprise_key TEXT NOT NULL,
     mode TEXT NOT NULL,
     account_set_id INTEGER REFERENCES account_sets(id) ON DELETE CASCADE,
     content_fingerprint TEXT NOT NULL,
     status TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     result_json TEXT NOT NULL DEFAULT '{}',
     error_code TEXT,
     error_message TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_import_batches_scope
     ON import_batches (source_system, enterprise_key, status)`,

  // ---- 逐张来源凭证追踪：跨批去重与内容修订判定的唯一依据 ----
  `CREATE TABLE IF NOT EXISTS import_voucher_sources (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     source_system TEXT NOT NULL,
     enterprise_key TEXT NOT NULL,
     source_voucher_id TEXT NOT NULL,
     account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,
     voucher_id INTEGER NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
     content_fingerprint TEXT NOT NULL,
     batch_id TEXT NOT NULL,
     created_at TEXT NOT NULL,
     UNIQUE (source_system, enterprise_key, source_voucher_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_import_voucher_sources_voucher
     ON import_voucher_sources (voucher_id)`,
  `CREATE INDEX IF NOT EXISTS idx_import_voucher_sources_batch
     ON import_voucher_sources (batch_id)`,
];

// ---------------------------------------------------------------- 数据库结构 v2
/** v1 的来源绑定 -> 规范企业账套映射；遇到互相矛盾的旧数据时拒绝迁移（不自动合并 / 删除 / 改名）。 */
function backfillEnterpriseAccountSets(db) {
  const rows = db.prepare(`SELECT * FROM import_source_bindings ORDER BY id`).all();
  const ownerByEnterprise = new Map();
  const ownerBySet = new Map();
  for (const row of rows) {
    const enterprise = row.enterprise_key;
    const setId = row.account_set_id;
    const existingSet = ownerByEnterprise.get(enterprise);
    if (existingSet !== undefined && existingSet !== setId) {
      throw new Error(`import_binding_conflict:enterprise_bound_to_multiple_sets:${enterprise}`);
    }
    const existingOwner = ownerBySet.get(setId);
    if (existingOwner !== undefined && existingOwner !== enterprise) {
      throw new Error(`import_binding_conflict:account_set_bound_to_multiple_enterprises:${setId}`);
    }
    if (existingSet === undefined) {
      db.prepare(`INSERT INTO import_enterprise_account_sets
                    (enterprise_key, enterprise_name, account_set_id, bound_at, bound_by)
                  VALUES (?,?,?,?,?)`)
        .run(enterprise, row.enterprise_name || "", setId, row.bound_at || nowIso(), row.bound_by || "import");
      ownerByEnterprise.set(enterprise, setId);
      ownerBySet.set(setId, enterprise);
    }
  }
}

/** 给 v1 的历史来源登记回填落库后指纹；凭证已被删除的登记保持空串（核验时按未验证处理，不猜）。 */
function backfillVoucherFingerprints(db) {
  const rows = db.prepare(`SELECT id, voucher_id FROM import_voucher_sources`).all();
  const findVoucher = db.prepare(`SELECT * FROM vouchers WHERE id=?`);
  const findEntries = db.prepare(
    `SELECT code, summary, debit, credit FROM voucher_entries WHERE voucher_id=? ORDER BY line_no`,
  );
  const update = db.prepare(`UPDATE import_voucher_sources SET voucher_fingerprint=? WHERE id=?`);
  for (const row of rows) {
    const voucher = findVoucher.get(row.voucher_id);
    if (!voucher) continue; // 已删除：留空，核验时给结构化冲突而不是静默重入账
    update.run(persistedVoucherFingerprint(voucher, findEntries.all(voucher.id)), row.id);
  }
}

const V2_STATEMENTS = [
  // ---- 规范企业身份 -> 唯一账套（数据库级保证一家企业一个账套、一个账套只属一家企业）----
  `CREATE TABLE IF NOT EXISTS import_enterprise_account_sets (
     enterprise_key TEXT PRIMARY KEY,
     enterprise_name TEXT NOT NULL DEFAULT '',
     account_set_id INTEGER NOT NULL UNIQUE REFERENCES account_sets(id) ON DELETE CASCADE,
     bound_at TEXT NOT NULL,
     bound_by TEXT NOT NULL DEFAULT 'import'
   )`,
  backfillEnterpriseAccountSets,

  // ---- 来源绑定改为「来源证据」：同企业可来自多个来源，但都指向同一个规范账套 ----
  `CREATE TABLE import_source_bindings_v2 (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     source_system TEXT NOT NULL,
     enterprise_key TEXT NOT NULL REFERENCES import_enterprise_account_sets(enterprise_key) ON DELETE CASCADE,
     enterprise_name TEXT NOT NULL DEFAULT '',
     bound_at TEXT NOT NULL,
     bound_by TEXT NOT NULL DEFAULT 'import',
     UNIQUE (source_system, enterprise_key)
   )`,
  `INSERT INTO import_source_bindings_v2
     (id, source_system, enterprise_key, enterprise_name, bound_at, bound_by)
   SELECT id, source_system, enterprise_key, enterprise_name, bound_at, bound_by
     FROM import_source_bindings`,
  `DROP TABLE import_source_bindings`,
  `ALTER TABLE import_source_bindings_v2 RENAME TO import_source_bindings`,
  `CREATE INDEX IF NOT EXISTS idx_import_bindings_enterprise
     ON import_source_bindings (enterprise_key)`,

  // ---- 逐张来源追踪：删除本机凭证后保留可追踪登记（去掉 vouchers 外键），并记录落库后指纹 ----
  `CREATE TABLE import_voucher_sources_v2 (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     source_system TEXT NOT NULL,
     enterprise_key TEXT NOT NULL,
     source_voucher_id TEXT NOT NULL,
     account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,
     voucher_id INTEGER NOT NULL,
     voucher_fingerprint TEXT NOT NULL DEFAULT '',
     content_fingerprint TEXT NOT NULL,
     batch_id TEXT NOT NULL,
     created_at TEXT NOT NULL,
     UNIQUE (source_system, enterprise_key, source_voucher_id)
   )`,
  `INSERT INTO import_voucher_sources_v2
     (id, source_system, enterprise_key, source_voucher_id, account_set_id, voucher_id,
      voucher_fingerprint, content_fingerprint, batch_id, created_at)
   SELECT id, source_system, enterprise_key, source_voucher_id, account_set_id, voucher_id,
          '', content_fingerprint, batch_id, created_at
     FROM import_voucher_sources`,
  `DROP TABLE import_voucher_sources`,
  `ALTER TABLE import_voucher_sources_v2 RENAME TO import_voucher_sources`,
  `CREATE INDEX IF NOT EXISTS idx_import_voucher_sources_voucher
     ON import_voucher_sources (voucher_id)`,
  `CREATE INDEX IF NOT EXISTS idx_import_voucher_sources_batch
     ON import_voucher_sources (batch_id)`,
  backfillVoucherFingerprints,
];

// ---------------------------------------------------------------- 数据库结构 v3
/** v2 的逐张来源登记回填「批次 → 逐张来源凭证」关联（历史批次都按 created 记录）。 */
function backfillBatchVouchers(db) {
  db.exec(`INSERT INTO import_batch_vouchers
             (batch_id, source_system, enterprise_key, source_voucher_id, account_set_id,
              voucher_id, content_fingerprint, action, created_at)
           SELECT batch_id, source_system, enterprise_key, source_voucher_id, account_set_id,
                  voucher_id, content_fingerprint, 'created', created_at
             FROM import_voucher_sources
            ORDER BY id`);
}

const V3_STATEMENTS = [
  // 跨批去重不会新增第二张凭证，但必须能回答「这一批到底处理了哪些来源凭证、各自是新建还是去重」。
  // 只存关联（不复制来源凭证 / 凭证），因此不会伪造第二个来源或第二张凭证；
  // 来源当前状态仍由 import_voucher_sources + 实时核验得出。
  `CREATE TABLE IF NOT EXISTS import_batch_vouchers (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     batch_id TEXT NOT NULL,
     source_system TEXT NOT NULL,
     enterprise_key TEXT NOT NULL,
     source_voucher_id TEXT NOT NULL,
     account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,
     voucher_id INTEGER NOT NULL,
     content_fingerprint TEXT NOT NULL,
     action TEXT NOT NULL,
     created_at TEXT NOT NULL,
     UNIQUE (batch_id, source_voucher_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_import_batch_vouchers_voucher
     ON import_batch_vouchers (voucher_id)`,
  `CREATE INDEX IF NOT EXISTS idx_import_batch_vouchers_scope
     ON import_batch_vouchers (source_system, enterprise_key, account_set_id)`,
  backfillBatchVouchers,
];

// ---------------------------------------------------------------- 数据库结构 v4
/** 加列前先看当前列（旧库 / 新建库 / 重试都要幂等）；表不存在时跳过（合成旧库可能只有子集表）。 */
const columnExists = (db, table, column) => {
  if (!tableExists(db, table)) return true; // 表不存在：跳过，不报错
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
};

const addColumnIfMissing = (table, column, ddl) => (db) => {
  if (columnExists(db, table, column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
};

/**
 * LOCAL-02 资产卡片补项契约（只加列，不改旧行语义）：
 *  acquired_period      显式取得 / 入账期间；留 NULL 表示未登记（**不回落** start_period，也不臆造取得日期；
 *                       核对时按「已存在」保守参与并报 asset_acquired_period_missing，经维护入口补登记后解除）
 *  opening_accumulated  补项期初累计（历史已入账的累计折旧 / 摊销，计入剩余可计提额）
 *  ledger_status        booked=参与卡片/总账核对；pending_purchase_voucher=已显式登记“尚未入固定资产账”
 *  ledger_note          未入账 / 补项原因（必填于非 booked）
 *  origin               purchase / supplement / import（补项来源留痕）
 */
const V4_STATEMENTS = [
  addColumnIfMissing("asset_cards", "acquired_period", "TEXT"),
  addColumnIfMissing("asset_cards", "opening_accumulated", "REAL NOT NULL DEFAULT 0"),
  addColumnIfMissing("asset_cards", "ledger_status", "TEXT NOT NULL DEFAULT 'booked'"),
  addColumnIfMissing("asset_cards", "ledger_note", "TEXT NOT NULL DEFAULT ''"),
  addColumnIfMissing("asset_cards", "origin", "TEXT NOT NULL DEFAULT 'purchase'"),
];

// ---------------------------------------------------------------- 数据库结构 v5
/**
 * LOCAL-03a 会计 profile 持久化（只加一列，不做准则转换）：
 *  - accounting_profile_id  不可变 profile ID（解析科目表 / 报表映射版本）；
 *  - 默认 'legacy-small-coa-v1'：**所有迁移前既有账套**（小企标签、企业标签、未知标签、空账套）
 *    一律成为 legacy 兼容账套，保留原 accounting_standard 字符串，不改历史科目 / 期初 / 凭证 / 卡片 / 批次 / 指纹；
 *  - 只存 profile ID，不另存可互相矛盾的 coaVersion / reportMappingVersion 多列；
 *  - 没有普通更新入口，本迁移也不按标签重种科目或把 legacy 升级成新准则。
 */
const V5_STATEMENTS = [
  addColumnIfMissing(
    "account_sets",
    "accounting_profile_id",
    "TEXT NOT NULL DEFAULT 'legacy-small-coa-v1'",
  ),
];

const migrations = [
  {
    version: 1,
    note: "LOCAL-01 增量导入：来源绑定 / 批次 / 逐张来源追踪（迁移前自动备份，可用 VACUUM INTO 备份文件回退）",
    steps: V1_STATEMENTS,
  },
  {
    version: 2,
    note: "LOCAL-01 一企一账套：规范企业->唯一账套、来源绑定改为来源证据、来源凭证删除后保留追踪并记录落库指纹",
    steps: V2_STATEMENTS,
  },
  {
    version: 3,
    note: "LOCAL-01 逐张批次追踪：批次->来源凭证关联（新建 / 去重各自留痕），回填历史批次",
    steps: V3_STATEMENTS,
  },
  {
    version: 4,
    note: "LOCAL-02 资产卡片补项契约：取得期间 / 期初累计 / 未入账登记 / 来源（只加列，旧行默认值不变）",
    steps: V4_STATEMENTS,
  },
  {
    version: 5,
    note: "LOCAL-03a 会计 profile：账套增加不可变 accounting_profile_id；迁移前既有账套一律 legacy 兼容，原 accounting_standard 与历史业务不变",
    steps: V5_STATEMENTS,
  },
];

export const tableExists = (db, name) =>
  !!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(name);

/** 当前 schema 版本；没有任何迁移记录时为 0（旧库 / 新库）。 */
export function schemaVersion(db) {
  if (!tableExists(db, "schema_migrations")) return 0;
  const r = db.prepare(`SELECT COALESCE(MAX(version),0) AS v FROM schema_migrations`).get();
  return Number(r?.v || 0);
}

export const MIGRATIONS = Object.freeze(migrations.map(migration => Object.freeze({...migration,steps:Object.freeze(migration.steps)})));
