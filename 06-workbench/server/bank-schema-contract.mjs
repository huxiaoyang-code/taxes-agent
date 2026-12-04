// 银行组件的静态结构契约，供安装校验和备份核验共用。

/** 本文件负责的组件 schema 版本。 */
export const BANK_SCHEMA_VERSION = 1;

/** 组件创建的持久对象（供自检 / 测试断言 / 文档使用）。 */
export const BANK_TABLES = Object.freeze([
  "bank_component_migrations",
  "bank_component_backups",
  "bank_accounts",
  "bank_batches",
  "bank_transactions",
  "bank_batch_rows",
  "bank_ambiguities",
  "bank_matches",
  "bank_audit_events",
  "bank_reconcile_runs",
]);

/**
 * 表级结构契约：列规范（类型 / NOT NULL / 默认值）+ 主键列顺序 + rowid 别名语义。
 * `columns` 由列规范键派生，避免「名字数组」和「完整列规格」两份清单各自漂移。
 *
 * `rowidAlias` 显式登记主键是否为 `INTEGER PRIMARY KEY` 的 rowid 别名：
 *  - `true`：不另建主键索引，主键列与 rowid 必须逐行相等（`bank_transactions` 等 `id INTEGER PRIMARY KEY`）；
 *  - `false`：主键另有自动索引（本组件的 `bank_accounts` / `bank_batches` 复合主键）。
 * 备份验证器按本字段核对**真实 rowid 语义**，因此这里写死事实，而不是按名字 / 列数推断。
 */
const tableContract = (columnSpecs, primaryKey, { rowidAlias }) => Object.freeze({
  columns: Object.freeze(Object.keys(columnSpecs)),
  columnSpecs: Object.freeze(columnSpecs),
  primaryKey: Object.freeze([...primaryKey]),
  rowidAlias: rowidAlias === true,
});

/**
 * 索引契约条目：列序 + UNIQUE / partial / 谓词 + **完整键语义**（`keys`）+ 来源 `origin`。
 *
 * 产品真实 DDL 里每个索引键都是「普通列 + `BINARY` 排序规则 + 升序 + 非表达式」。把这一事实
 * 写进契约（而不是只记列名），才能拒绝 `COLLATE NOCASE` / `RTRIM` / `DESC` / 表达式等
 * 改变真实写入行为的同名索引。`origin` 固定来源：命名索引只能来自 `CREATE INDEX`（`c`），
 * 自动索引只能来自表级 PRIMARY KEY（`pk`）或 UNIQUE 约束（`u`）。
 *
 * 业务写门槛（`bankSchemaContract`）与备份验证器（LOCAL-06 `local-backup.mjs`）都按
 * `keys` / `origin` / `unique` / `partial` / `where` **逐项**比对；备份验证器还会把这些
 * 事实写进组件结构契约并核对真实 rowid 别名语义（见 `BANK_COMPONENT_STRUCTURE`）。
 */
const indexContract = ({ index = null, table, columns, unique, partial = false, where = null, origin }) => Object.freeze({
  index,
  table,
  columns: Object.freeze([...columns]),
  unique,
  partial,
  where: where ?? null,
  origin,
  keys: Object.freeze(columns.map((column) => Object.freeze({
    column, collation: "BINARY", desc: false, expression: false, rowid: false,
  }))),
});

/**
 * 组件结构契约（v1）：表 / 关键列 / 主键 / 索引（含 UNIQUE 与部分索引）/ 外键动作。
 *
 * 用途：
 *  - 业务写前结构自检（`assertBankSchemaReady`）：缺表 / 缺列 / 主键 / UNIQUE / FK 动作不符
 *    一律在写入前结构化拒绝，不用 `CREATE TABLE IF NOT EXISTS` 静默修补坏库；
 *  - 文档与后续备份 / 恢复组合的结构核对依据（外部模块可 import 本常量）。
 *
 * 本契约只做**结构**核对（sqlite_master / PRAGMA），不做全表内容扫描。
 * 版本升级必须显式改这里并新增迁移；本版本仍只有 v1，不伪造 v2。
 */
export const BANK_SCHEMA_CONTRACT = Object.freeze({
  version: BANK_SCHEMA_VERSION,
  tables: Object.freeze({
    bank_component_migrations: tableContract({
      version: "INTEGER",
      applied_at: "TEXT NOT NULL",
      note: "TEXT",
    }, ["version"], { rowidAlias: true }),
    bank_component_backups: tableContract({
      id: "INTEGER",
      version: "INTEGER NOT NULL",
      path: "TEXT NOT NULL",
      bytes: "INTEGER",
      integrity: "TEXT NOT NULL DEFAULT 'unknown'",
      created_at: "TEXT NOT NULL",
      note: "TEXT",
    }, ["id"], { rowidAlias: true }),
    bank_accounts: tableContract({
      account_set_id: "INTEGER NOT NULL",
      bank_account_id: "TEXT NOT NULL",
      source_id: "TEXT NOT NULL",
      currency: "TEXT NOT NULL",
      gl_account_code: "TEXT NOT NULL",
      display_name: "TEXT NOT NULL DEFAULT ''",
      bank_account_no: "TEXT NOT NULL DEFAULT ''",
      created_at: "TEXT NOT NULL",
    }, ["account_set_id", "bank_account_id"], { rowidAlias: false }),
    bank_batches: tableContract({
      account_set_id: "INTEGER NOT NULL",
      bank_account_id: "TEXT NOT NULL",
      source_id: "TEXT NOT NULL",
      batch_id: "TEXT NOT NULL",
      currency: "TEXT NOT NULL",
      period: "TEXT NOT NULL",
      content_sha256: "TEXT NOT NULL",
      mapping_fingerprint: "TEXT NOT NULL",
      normalization_version: "TEXT NOT NULL",
      status: "TEXT NOT NULL",
      row_count: "INTEGER NOT NULL DEFAULT 0",
      imported_rows: "INTEGER NOT NULL DEFAULT 0",
      reused_rows: "INTEGER NOT NULL DEFAULT 0",
      ambiguous_rows: "INTEGER NOT NULL DEFAULT 0",
      attempts: "INTEGER NOT NULL DEFAULT 1",
      replay_of_batch: "TEXT",
      result_json: "TEXT NOT NULL DEFAULT '{}'",
      error_code: "TEXT",
      error_message: "TEXT",
      created_at: "TEXT NOT NULL",
      updated_at: "TEXT NOT NULL",
    }, ["account_set_id", "bank_account_id", "batch_id"], { rowidAlias: false }),
    bank_transactions: tableContract({
      id: "INTEGER",
      account_set_id: "INTEGER NOT NULL",
      bank_account_id: "TEXT NOT NULL",
      source_id: "TEXT NOT NULL",
      currency: "TEXT NOT NULL",
      txn_date: "TEXT NOT NULL",
      period: "TEXT NOT NULL",
      direction: "TEXT NOT NULL",
      amount_cents: "INTEGER NOT NULL",
      summary: "TEXT NOT NULL DEFAULT ''",
      bank_ref_id: "TEXT",
      balance_after_cents: "INTEGER",
      content_fingerprint: "TEXT NOT NULL",
      row_fingerprint: "TEXT NOT NULL",
      batch_id: "TEXT NOT NULL",
      row_index: "INTEGER NOT NULL",
      origin: "TEXT NOT NULL",
      created_at: "TEXT NOT NULL",
    }, ["id"], { rowidAlias: true }),
    bank_batch_rows: tableContract({
      id: "INTEGER",
      account_set_id: "INTEGER NOT NULL",
      bank_account_id: "TEXT NOT NULL",
      batch_id: "TEXT NOT NULL",
      row_index: "INTEGER NOT NULL",
      row_sha256: "TEXT NOT NULL",
      row_fingerprint: "TEXT",
      status: "TEXT NOT NULL",
      transaction_id: "INTEGER",
      ambiguity_id: "INTEGER",
      note: "TEXT NOT NULL DEFAULT ''",
      created_at: "TEXT NOT NULL",
    }, ["id"], { rowidAlias: true }),
    bank_ambiguities: tableContract({
      id: "INTEGER",
      account_set_id: "INTEGER NOT NULL",
      bank_account_id: "TEXT NOT NULL",
      source_id: "TEXT NOT NULL",
      batch_id: "TEXT NOT NULL",
      row_index: "INTEGER NOT NULL",
      txn_date: "TEXT NOT NULL",
      period: "TEXT NOT NULL",
      direction: "TEXT NOT NULL",
      amount_cents: "INTEGER NOT NULL",
      summary: "TEXT NOT NULL DEFAULT ''",
      currency: "TEXT NOT NULL",
      row_fingerprint: "TEXT NOT NULL",
      content_fingerprint: "TEXT NOT NULL",
      batch_row_sha256: "TEXT NOT NULL",
      candidate_transaction_ids: "TEXT NOT NULL DEFAULT '[]'",
      status: "TEXT NOT NULL",
      decision: "TEXT",
      decision_reason: "TEXT",
      resolved_transaction_id: "INTEGER",
      resolved_at: "TEXT",
      created_at: "TEXT NOT NULL",
    }, ["id"], { rowidAlias: true }),
    bank_matches: tableContract({
      id: "INTEGER",
      account_set_id: "INTEGER NOT NULL",
      bank_account_id: "TEXT NOT NULL",
      currency: "TEXT NOT NULL",
      transaction_id: "INTEGER",
      voucher_id: "INTEGER NOT NULL",
      entry_id: "INTEGER NOT NULL",
      entry_line_no: "INTEGER NOT NULL",
      status: "TEXT NOT NULL",
      snapshot_json: "TEXT NOT NULL",
      reason: "TEXT NOT NULL DEFAULT ''",
      confirmed_at: "TEXT NOT NULL",
      cancelled_at: "TEXT",
      cancel_reason: "TEXT",
      invalidated_at: "TEXT",
      invalidation_reason: "TEXT",
    }, ["id"], { rowidAlias: true }),
    bank_audit_events: tableContract({
      id: "INTEGER",
      account_set_id: "INTEGER",
      bank_account_id: "TEXT",
      event_type: "TEXT NOT NULL",
      subject_type: "TEXT NOT NULL DEFAULT ''",
      subject_id: "TEXT NOT NULL DEFAULT ''",
      detail_json: "TEXT NOT NULL DEFAULT '{}'",
      created_at: "TEXT NOT NULL",
    }, ["id"], { rowidAlias: true }),
    bank_reconcile_runs: tableContract({
      id: "INTEGER",
      account_set_id: "INTEGER NOT NULL",
      bank_account_id: "TEXT NOT NULL",
      currency: "TEXT NOT NULL",
      period: "TEXT NOT NULL",
      as_of: "TEXT NOT NULL",
      status: "TEXT NOT NULL",
      book_close_cents: "INTEGER NOT NULL",
      adjusted_book_cents: "INTEGER NOT NULL",
      statement_close_cents: "INTEGER NOT NULL",
      adjusted_bank_cents: "INTEGER NOT NULL",
      difference_cents: "INTEGER NOT NULL",
      result_json: "TEXT NOT NULL",
      stale: "INTEGER NOT NULL DEFAULT 0",
      stale_reason: "TEXT",
      created_at: "TEXT NOT NULL",
    }, ["id"], { rowidAlias: true }),
  }),
  /**
   * 索引契约：`index` 有名字时按名字核对，没有名字时按（来源 + 表 + 完整键语义 + unique + partial + 谓词）
   * 签名核对（用于表级 PRIMARY KEY / UNIQUE 约束生成的自动索引）。部分索引的 `where` 写契约谓词，
   * 运行时与 `sqlite_master.sql` 中的实际谓词做规范化整体比对。
   *
   * 每个条目同时固定**完整索引键语义**（`keys`：逐键列名 / collation / 方向 / 是否表达式 / 是否 rowid）
   * 与索引来源 `origin`（命名索引只能来自 `CREATE INDEX` 的 `c`；自动索引只能是 `pk` / `u`）。
   * 只比列名会让「同样的列名但 collation 变了」蒙混过关：例如给 `bank_ref_id` 加
   * `COLLATE NOCASE`，`Ref-A` 与 `ref-a` 会在 UNIQUE 索引里相撞，同一份流水从「2 条成功」
   * 变成「第 2 条 UNIQUE 失败」。方向（DESC）与表达式同理。
   */
  indexes: Object.freeze([
    indexContract({ index: "idx_bank_accounts_gl", table: "bank_accounts", columns: ["account_set_id", "gl_account_code"], unique: true, origin: "c" }),
    indexContract({ index: "idx_bank_accounts_source", table: "bank_accounts", columns: ["account_set_id", "source_id"], unique: false, origin: "c" }),
    indexContract({ table: "bank_accounts", columns: ["account_set_id", "bank_account_id"], unique: true, origin: "pk" }),
    indexContract({ index: "idx_bank_batches_file", table: "bank_batches", columns: ["account_set_id", "bank_account_id", "source_id", "content_sha256"], unique: false, origin: "c" }),
    indexContract({ index: "idx_bank_batches_status", table: "bank_batches", columns: ["account_set_id", "bank_account_id", "status"], unique: false, origin: "c" }),
    indexContract({ table: "bank_batches", columns: ["account_set_id", "bank_account_id", "batch_id"], unique: true, origin: "pk" }),
    indexContract({ index: "idx_bank_txn_ref", table: "bank_transactions", columns: ["account_set_id", "bank_account_id", "source_id", "bank_ref_id"], unique: true, partial: true, where: "bank_ref_id IS NOT NULL", origin: "c" }),
    indexContract({ index: "idx_bank_txn_batch_row", table: "bank_transactions", columns: ["account_set_id", "bank_account_id", "batch_id", "row_index"], unique: true, origin: "c" }),
    indexContract({ index: "idx_bank_txn_scope_date", table: "bank_transactions", columns: ["account_set_id", "bank_account_id", "txn_date"], unique: false, origin: "c" }),
    indexContract({ index: "idx_bank_txn_fingerprint", table: "bank_transactions", columns: ["account_set_id", "bank_account_id", "source_id", "row_fingerprint"], unique: false, origin: "c" }),
    indexContract({ index: "idx_bank_batch_rows_txn", table: "bank_batch_rows", columns: ["transaction_id"], unique: false, origin: "c" }),
    indexContract({ table: "bank_batch_rows", columns: ["account_set_id", "bank_account_id", "batch_id", "row_index"], unique: true, origin: "u" }),
    indexContract({ index: "idx_bank_ambiguities_status", table: "bank_ambiguities", columns: ["account_set_id", "bank_account_id", "status"], unique: false, origin: "c" }),
    indexContract({ table: "bank_ambiguities", columns: ["account_set_id", "bank_account_id", "batch_id", "row_index"], unique: true, origin: "u" }),
    indexContract({ index: "idx_bank_matches_active_txn", table: "bank_matches", columns: ["transaction_id"], unique: true, partial: true, where: "status = 'confirmed'", origin: "c" }),
    indexContract({ index: "idx_bank_matches_active_entry", table: "bank_matches", columns: ["account_set_id", "entry_id"], unique: true, partial: true, where: "status = 'confirmed'", origin: "c" }),
    indexContract({ index: "idx_bank_matches_scope", table: "bank_matches", columns: ["account_set_id", "bank_account_id", "status"], unique: false, origin: "c" }),
    indexContract({ index: "idx_bank_audit_scope", table: "bank_audit_events", columns: ["account_set_id", "bank_account_id", "event_type"], unique: false, origin: "c" }),
    indexContract({ index: "idx_bank_reconcile_scope", table: "bank_reconcile_runs", columns: ["account_set_id", "bank_account_id", "period", "as_of"], unique: false, origin: "c" }),
  ]),
  /** 外键契约：列顺序、目标表 / 列与 `ON UPDATE` / `ON DELETE` 动作都必须与 DDL 一致；
   *  运行时按表比较完整集合（含重复约束），未列外键的表实际也必须没有外键。 */
  foreignKeys: Object.freeze([
    { table: "bank_accounts", columns: ["account_set_id"], refTable: "account_sets", refColumns: ["id"], onDelete: "CASCADE" },
    { table: "bank_batches", columns: ["account_set_id", "bank_account_id"], refTable: "bank_accounts", refColumns: ["account_set_id", "bank_account_id"], onDelete: "CASCADE" },
    { table: "bank_transactions", columns: ["account_set_id", "bank_account_id"], refTable: "bank_accounts", refColumns: ["account_set_id", "bank_account_id"], onDelete: "CASCADE" },
    { table: "bank_transactions", columns: ["account_set_id", "bank_account_id", "batch_id"], refTable: "bank_batches", refColumns: ["account_set_id", "bank_account_id", "batch_id"], onDelete: "CASCADE" },
    { table: "bank_batch_rows", columns: ["transaction_id"], refTable: "bank_transactions", refColumns: ["id"], onDelete: "SET NULL" },
    { table: "bank_batch_rows", columns: ["account_set_id", "bank_account_id", "batch_id"], refTable: "bank_batches", refColumns: ["account_set_id", "bank_account_id", "batch_id"], onDelete: "CASCADE" },
    { table: "bank_ambiguities", columns: ["resolved_transaction_id"], refTable: "bank_transactions", refColumns: ["id"], onDelete: "SET NULL" },
    { table: "bank_ambiguities", columns: ["account_set_id", "bank_account_id", "batch_id"], refTable: "bank_batches", refColumns: ["account_set_id", "bank_account_id", "batch_id"], onDelete: "CASCADE" },
    { table: "bank_matches", columns: ["transaction_id"], refTable: "bank_transactions", refColumns: ["id"], onDelete: "SET NULL" },
  ]),
});

/**
 * 备份 / 恢复支持所用的完整银行组件结构契约（schema v1）。
 *
 * 与业务写门槛共用 `BANK_SCHEMA_CONTRACT` 的表 / 列 / 主键 / 索引 / 外键定义，
 * 只把列规范与外键动作整理成备份验证器可直接逐项比对的形状：
 *  - `tables[].columns` 是列规范对象（类型 / NOT NULL / 默认值），不是只有列名；
 *  - `tables[].primaryKey` / `tables[].rowidAlias` 显式描述主键列序与 rowid 别名语义，
 *    备份验证器按真实 rowid 逐行核对（不再按列名猜「是不是 rowid 别名」）；
 *  - `tables[].unique` 用**对象数组**描述该表所有唯一性约束（主键自动索引 / 表级 UNIQUE /
 *    命名唯一索引），每项带 `origin`、可选的 `index` 名字、`partial` / `where` 与逐键 `columns`
 *    （`name` / `collation` / `desc` / `expression` / `rowid`）：与核心（LOCAL-02）备份契约
 *    的「唯一性键对象」模型一致，不退回旧版「只有列名数组」的形状，也不在备份侧动态放松；
 *  - `foreignKeys[].actions` 固定 `ON DELETE` / `ON UPDATE` / `MATCH`（未声明的按 SQLite 默认
 *    `NO ACTION` / `NONE`）；
 *  - `indexes` 保留**全部**索引条目的名字（若有）、列序、UNIQUE / partial 与规范化后的部分索引谓词，
 *    并携带 `keys`（逐键 collation / 方向 / 是否表达式 / 是否 rowid）与 `origin`
 *    （`c` / `pk` / `u`）；备份验证器把每一张表的实际索引集合逐条比对到该契约，
 *    数量 / 额外 / 缺失 / 互相替代（例如命名唯一索引被表级 UNIQUE 顶替）一律拒绝；
 *  - `triggers` / `views` 固定为空：本版本真实 DDL 不创建任何触发器或视图，
 *    备份验证器会把任何引用 `bank_*` 的未登记触发器 / 视图当成未知对象拒绝。
 */
export const BANK_COMPONENT_STRUCTURE = Object.freeze({
  name: "bank",
  version: BANK_SCHEMA_VERSION,
  tables: Object.freeze(Object.fromEntries(Object.entries(BANK_SCHEMA_CONTRACT.tables).map(([name, spec]) => [
    name,
    Object.freeze({
      columns: spec.columnSpecs,
      primaryKey: spec.primaryKey,
      rowidAlias: spec.rowidAlias === true,
      // 唯一性键契约：直接来自同一份 BANK_SCHEMA_CONTRACT.indexes（unique=true 的条目），
      // 每个键保留 collation / 方向 / 表达式 / rowid 语义与来源 / 名字 / 部分谓词。
      unique: Object.freeze(BANK_SCHEMA_CONTRACT.indexes
        .filter((entry) => entry.table === name && entry.unique === true)
        .map((entry) => Object.freeze({
          origin: entry.origin,
          index: entry.index ?? null,
          partial: entry.partial === true,
          where: entry.where ?? null,
          columns: Object.freeze(entry.keys.map((key) => Object.freeze({
            name: key.column,
            collation: key.collation,
            desc: key.desc === true,
            expression: key.expression === true,
            rowid: key.rowid === true,
          }))),
        }))),
      foreignKeys: Object.freeze(BANK_SCHEMA_CONTRACT.foreignKeys
        .filter((fk) => fk.table === name)
        .map((fk) => Object.freeze({
          from: Object.freeze([...fk.columns]),
          table: fk.refTable,
          to: Object.freeze([...fk.refColumns]),
          actions: Object.freeze({
            onDelete: fk.onDelete ?? "NO ACTION",
            onUpdate: fk.onUpdate ?? "NO ACTION",
            match: fk.match ?? "NONE",
          }),
        }))),
    }),
  ]))),
  indexes: BANK_SCHEMA_CONTRACT.indexes,
  triggers: Object.freeze([]),
  views: Object.freeze([]),
});

/** 指向单引号字符串字面量起点，返回结尾单引号下标（'' 转义按两个字符处理）。 */
function skipSqlString(text, start) {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "'") {
      if (text[i + 1] === "'") { i += 2; continue; }
      return i;
    }
    i += 1;
  }
  return text.length - 1;
}

/** 去掉整体外层括号（只有当首尾括号确实配对时才剥）。 */
function stripOuterParens(text) {
  let out = text;
  for (;;) {
    if (!out.startsWith("(") || !out.endsWith(")")) return out;
    let depth = 0;
    let paired = true;
    for (let i = 0; i < out.length; i += 1) {
      const ch = out[i];
      if (ch === "'") { i = skipSqlString(out, i); continue; }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0 && i !== out.length - 1) { paired = false; break; }
      }
    }
    if (!paired) return out;
    out = out.slice(1, -1);
  }
}

/**
 * 谓词规范化：删除字面量之外的空白、把未加引号 / 双引号 / 反引号 / 方括号标识符统一小写，
 * 剥掉整体外层括号；**保留单引号字符串字面量的原始大小写**。
 * 只用于把契约里的可读谓词与 sqlite_master 中实际 DDL 文本整体比对（不做 substring 判断）。
 */
export function canonicalCondition(text) {
  if (text === null || text === undefined) return null;
  const source = String(text);
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'") {
      const end = skipSqlString(source, i);
      out += source.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "`") {
      let j = i + 1;
      let ident = "";
      while (j < source.length) {
        if (source[j] === ch) {
          if (source[j + 1] === ch) { ident += ch; j += 2; continue; }
          break;
        }
        ident += source[j];
        j += 1;
      }
      out += ident.toLowerCase();
      i = j + 1;
      continue;
    }
    if (ch === "[") {
      const close = source.indexOf("]", i + 1);
      const ident = close > 0 ? source.slice(i + 1, close) : source.slice(i + 1);
      out += ident.toLowerCase();
      i = close > 0 ? close + 1 : source.length;
      continue;
    }
    if (/\s/.test(ch)) { i += 1; continue; }
    out += ch.toLowerCase();
    i += 1;
  }
  return stripOuterParens(out) || null;
}

/** 从 sqlite_master.sql 里取出索引列清单之后的 WHERE 谓词原文（无则 null）。 */
export function indexWhereSql(sql) {
  const text = String(sql ?? "");
  if (!text) return null;
  let depth = 0;
  let end = -1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'") { i = skipSqlString(text, i); continue; }
    if (ch === "(") { depth += 1; continue; }
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return null;
  const tail = text.slice(end + 1).trim();
  const m = /^WHERE\b([\s\S]+)$/i.exec(tail);
  return m ? (m[1].trim() || null) : null;
}

/** 供备份 / 恢复验证器复用同一套部分索引谓词规范化（避免两处判定漂移）。 */
export const canonicalSqlCondition = canonicalCondition;

/** 供备份 / 恢复验证器从 sqlite_master 取部分索引的 WHERE 原文。 */
export const indexWherePredicate = indexWhereSql;
