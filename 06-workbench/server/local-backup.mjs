import { normalizeBinding } from './local-audit-binding.mjs';
import { terminalEvent, terminalUpdate } from './local-audit-terminal.mjs';
import * as Intent from './local-restore-plan.mjs';
import { auditError as fail } from './local-audit.mjs';
import { SCHEMA_STATEMENTS, V2_STATEMENTS, V3_STATEMENTS, readBatchInstance } from './local-batch-schema.mjs';
import { nowIso } from './import-migrations.mjs';
import { initialBatchInstance, initialInstanceSql, initialBatchBindings } from './local-batch-bindings.mjs';
import { assertInstalledSchema, V1_STATEMENTS, V2_STEPS, currentAuditInstanceId, IMMUTABLE_OPERATION_COLUMNS, targetsOfRow } from './local-audit-schema.mjs';
import {
  RESTORE_CONTROL_TABLES, RESTORE_CONTROL_SQL, inspectRestoreControl, restoreControlFacts,
  assertRestoreControl, restoreHash, restoreCanonical, restorePathKey, plainRestorePath,
  restoreDigest, restoreTechId, isRestoreUuid, restoreError, readRestoreActivation,
  RESTORE_ACTIVATION_FILE
} from './local-restore-control.mjs';
import {
  openRestoreLedger, restoreLedgerId, beginRestoreOperation, markRestorePrepared,
  completeRestoreOperation, failRestoreOperation, getRestoreOperation,
  reconcileRestoreOperation
} from './local-restore-audit.mjs';
import { randomUUID } from 'node:crypto';
// local-backup.mjs — LOCAL-06 独立子包：运行中 SQLite 一致性快照 + 可验证备份清单 + 恢复到全新独立目标。
//
// 设计约束（相关入口与测试见 docs/CODE-INDEX.md#audit-lock-batch-backup-restore）：
// 1) **无模块级副作用**：不 import db.mjs，不在导入时打开任何数据库、不读默认数据目录、不创建目录。
//    所有函数只处理调用方**显式传入**的路径（源库文件 / 新备份目录 / 新恢复目标目录）。
// 2) 快照在**真正只读**的连接（`readOnly: true`）上用 `VACUUM INTO` 生成：单文件一致快照，
//    包含 WAL 中已提交（未 checkpoint）的数据，不包含其它连接尚未提交的事务。
//    只读连接不会 checkpoint、不会删 `-wal`、不会写源主库；`-shm` 可能因 SQLite 读锁 / 读标记
//    协调而发生变化，那是锁协调而不是业务数据变化（见文档 §2）。
//    禁止直接复制主库文件、忽略 `-wal`，或用可写连接打开源库。
//    与 import-storage.mjs 的迁移前备份契约一致（同样是 VACUUM INTO + 独立只读连接验完整性），
//    但**不复用**「文件大小非 0 就当可用快照」的判定：这里始终重新生成并重新验证。
// 3) 结构版本只支持**三个精确的真实结构**：v3（LOCAL-01）、v4（LOCAL-02 资产卡片补项）、v5（持久 profile 列）。
//    每个版本有**独立**的结构契约（`STRUCTURE_V3` / `STRUCTURE_V4` / `STRUCTURE_V5`），逐表校验列名 / 声明类型 /
//    NOT NULL / **默认值**、主键列顺序与 **rowid 别名语义**、唯一性键的**完整比较语义**
//    （键列顺序 / 排序规则 `BINARY` / `NOCASE` / `RTRIM` / 升降序 / 表达式 / 部分索引），以及
//    外键，并校验 `schema_migrations` 记录
//    从 1 到该版本连续且与版本一致、`schema_backups` 记录存在。外键按**真实外键分组**
//    （多列外键整体比较，不只比目标列）与期望外键**一对一**比对 `ON DELETE` / `ON UPDATE` / `MATCH`
//    动作（同一列组对同一目标重复声明也一样逐组验动作并拒绝 `foreign_key_duplicate`，绝不用
//    「按目标键建 Map」静默覆盖）：只改动作的伪结构（例如把 `ON DELETE CASCADE` 改成 `NO ACTION`）
//    会伪装成兼容结构，恢复后真实删除账套才失败，必须拒绝。
//    缺表 / 缺列 / 缺关键约束 / 默认值不符 / 动作不符 / 重复或未声明的外键 / 伪造或矛盾迁移记录 /
//    未在本契约内的表（未来组件）一律拒绝；旧版本库（< v3）给 `schema_outdated`，
//    未来版本给 `schema_unsupported`，都要求先由产品真实入口升级 / 换新版工具，
//    本模块**不**替候选库初始化或迁移。**只把版本号抬高而结构仍是旧版本**会被缺列 / 列类型 /
//    默认值比对拦住（不会因为「版本号写了 4」就当成 v4）。
//    v3 备份按 v3 契约只读验证并原样恢复到全新目标（**不**就地迁移备份 / 源库）；
//    之后由产品真实入口打开才走既有 v3→v4 迁移路径。
// 4) 清单（manifest.json）绑定产品 / 格式 / 格式版本 / 应用版本（信息性）/ 结构版本与迁移记录 /
//    表清单 / 每表行数与内容摘要 / 快照字节数、sha256、页大小、journal mode。
//    验证端只信**自己重新计算**的结果：不按清单自报的路径取文件，不信清单自报的版本 / 页大小 /
//    journal mode / user_version / 行数与摘要，逐项与真实快照比对。
// 5) 恢复只写**全新目录**：目标已存在（含空目录、文件、符号链接）一律拒绝且内容完全不动。
//    发布顺序是「partial 临时文件 → fsync → 原子 rename → 再验证已发布文件」，
//    失败或中断只会留下 `.restore-incomplete` 标记 / partial 残留，不会出现被当成成功的 workbench.db。
//    「目标在备份目录内」的判定用**真实路径**（realpath）比较两侧，父目录 junction 别名不能绕过。
// 6) 不执行备份文件里的 SQL、不对候选库做初始化或迁移：只以 `readOnly` 打开并执行固定 PRAGMA / SELECT，
//    因此不会「修好」不合格的库来让验证通过。
// 7) 错误一律返回稳定 code，不回显账务原文、原始 SQL、堆栈或绝对路径；明细只含字段名、计数、
//    表名 / 列名、版本号与固定的 reason 标记。

import { inspectAuditSchema, auditComponentContract, auditSchemaFacts, AUDIT_TABLES } from './local-audit-schema.mjs';
import { AUDIT_COMPONENT } from './local-audit.mjs';
import { LOCAL_BATCH_COMPONENT, LOCAL_BATCH_TABLES, inspectBatchSchema, batchComponentContract, batchSchemaFacts } from './local-batch-schema.mjs';
import { AUX_TABLES, AUX_COMPONENT_STRUCTURE, auxiliaryComponentContract, inspectAuxiliarySchema } from './auxiliary-schema.mjs';
import {
  BUSINESS_MEMORY_COMPONENT, BUSINESS_MEMORY_TABLES, businessMemoryComponentContract,
  businessMemorySchemaFacts, inspectBusinessMemorySchema
} from './business-memory-schema.mjs';
import { REPORT_TRACE_COMPONENT, REPORT_TRACE_CONTRACT, inspectReportTraceSchema } from './report-trace-schema.mjs';
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { IMPORT_SCHEMA_VERSION, schemaVersion } from './import-migrations.mjs';
import {
  BANK_COMPONENT_STRUCTURE,
  BANK_TABLES,
  canonicalSqlCondition,
  indexWherePredicate,
} from './bank-schema-contract.mjs';

/** 备份清单格式标识；格式不匹配一律拒绝恢复。 */
export const BACKUP_FORMAT = "youshu-workbench-local-backup";
/** 清单格式版本；未来升级格式必须递增，旧代码遇到更高的版本必须拒绝。 */
export const BACKUP_FORMAT_VERSION = 1;
/** 产品标识，用来拒绝「非本产品库 / 别人的备份」。 */
export const PRODUCT_ID = "youshu-workbench";

/** 备份目录内的固定文件名（验证端不按清单里的路径找文件）。 */
export const SNAPSHOT_FILE = "workbench.db.snapshot";
export const MANIFEST_FILE = "manifest.json";
/** 恢复目标内的数据库文件名（当前产品数据目录布局：<dir>/workbench.db）。 */
export const TARGET_DATABASE_FILE = "workbench.db";
/** 恢复回执（不含任何绝对路径，可随目标目录一起备份 / 汇报）。 */
export const RESTORE_RECEIPT_FILE = "restore.json";

/** 未完成标记：备份目录内表示「生成中 / 中断」，恢复目标内表示「发布中 / 中断」。 */
export const BACKUP_INCOMPLETE_MARKER = ".local-backup-incomplete";
export const RESTORE_INCOMPLETE_MARKER = ".restore-incomplete";
/** 临时文件前缀；任何 `.partial-*` 残留都视为未完成。 */
export const PARTIAL_PREFIX = ".partial-";

/**
 * 本模块**已按真实结构逐项验证**的 schema 版本集合（当前真实产品到 v5）。
 *
 * - v3：LOCAL-01 迁移后的结构（核心会计表 + 导入表 + 迁移 / 备份记录表，无资产补项列）；
 * - v4：LOCAL-02 在 v3 基础上只给 `asset_cards` 增加 5 列（取得期间 / 期初累计 / 未入账登记 /
 *   补项原因 / 来源），表集合不变。
 *
 * - v5：v4 + account_sets.accounting_profile_id TEXT NOT NULL DEFAULT legacy-small-coa-v1；
 *   不新增表 / FK / 索引 / 触发器。
 *
 * 三个版本各自有独立结构契约（列 / 类型 / NOT NULL / 默认值 / 主键 / 唯一性键比较语义 /
 * 外键动作 /
 * 迁移记录连续性 / 迁移前备份记录）。**不在集合内的版本一律拒绝**：更旧 → `schema_outdated`，
 * 更新（未来 v6+）→ `schema_unsupported`。
 *
 * 未来再新增版本必须：按真实 DDL 新增独立结构契约、补真实 SQLite 行为与合成临时库验收、
 * 再把它加入本集合。**不允许**仅因为表清单是动态计算的、或只把版本号抬高，就把新版本当成已支持。
 */
export const SUPPORTED_SCHEMA_VERSIONS = Object.freeze([3, 4, 5]);
/** 当前支持的最高 schema 版本（`backupContract().supportedSchemaVersion`）。 */
export const SUPPORTED_SCHEMA_VERSION = 5;

/** 核心会计表（本产品业务数据；缺任何一个都不是本产品库）。 */
const CORE_ACCOUNTING_TABLES = Object.freeze([
  "account_sets",
  "accounts",
  "opening_balances",
  "periods",
  "vouchers",
  "voucher_entries",
  "asset_cards",
  "asset_depreciation_runs",
]);

/** 导入 / 版本化迁移表（LOCAL-01 schema v3 起，v4 未改变这些表）。 */
const IMPORT_SCHEMA_TABLES = Object.freeze([
  "schema_migrations",
  "schema_backups",
  "import_enterprise_account_sets",
  "import_source_bindings",
  "import_batches",
  "import_voucher_sources",
  "import_batch_vouchers",
]);

/**
 * 唯一性比较的一个键列（真实 DDL 没写 `COLLATE` 时 SQLite 的默认是 `BINARY` + `ASC`）。
 * 排序规则 / 方向 / 键列顺序都是业务语义：`NOCASE` 会让 `Ref-A` 与 `ref-a` 撞唯一约束。
 */
const collationKey = (name, collation = "BINARY") => Object.freeze({ name, collation, desc: false });
/** 一条**真实存在**的唯一性约束：`pk` = 主键索引，`u` = 表级 / 列级 `UNIQUE (...)` 约束。 */
const uniqueConstraint = (origin, ...columns) => Object.freeze({ origin, columns: Object.freeze(columns) });

/**
 * 真实结构规范的**共用部分**（v3 与 v4 在这些表上逐字相同 —— 真实 DDL 相同）。
 *
 * 逐表声明列名 / 声明类型 / NOT NULL / **默认值**、主键列顺序、**唯一性键的完整比较语义**、
 * 外键（本表列 -> 目标表(目标列)，动作见 `REAL_FOREIGN_KEY_ACTIONS`）。
 * 列规范写成 `"<TYPE>[ NOT NULL][ DEFAULT <literal>]"`，`<literal>` 必须与
 * `PRAGMA table_info` 的 `dflt_value` **逐字**一致（SQLite 原样保存 DDL 里的默认值文本）：
 * `DEFAULT ''` → `''`、`DEFAULT 0.05` → `0.05`、`DEFAULT 'booked'` → `'booked'`。
 * `INTEGER PRIMARY KEY` 在 SQLite 里 `PRAGMA table_info` 的 notnull 为 0、dflt 为 null，
 * 因此这类主键列按 `"INTEGER"` 声明。
 *
 * 唯一性除了「哪些列」还有**比较规则**：
 * - `unique` 逐条声明真实存在的唯一性约束（`pk` 主键索引 / `u` = `UNIQUE (...)` 约束），
 *   每条用 `collationKey(<列>[, <排序规则>])` 给出键列，默认就是真实 DDL 的 `BINARY` + `ASC`；
 *   键列顺序、`COLLATE NOCASE` / `RTRIM`、`DESC`、表达式键、`WHERE` 部分索引都会改变
 *   「哪些业务写入必须被拒绝」，因此逐项比对，**不按列名集合放宽**；
 * - 真实 v3 / v4 没有命名唯一索引（v1 的 `idx_import_bindings_set` 在 v2 重建
 *   `import_source_bindings` 时已随旧表删除，**不得按旧 DDL 要求它存在**）；
 *   快照里出现契约外的唯一索引（含 `origin=c` 的 `CREATE UNIQUE INDEX`）一律拒绝；
 * - `rowidAlias: true` 表示主键就是 `INTEGER PRIMARY KEY` 的 rowid 别名（不另建主键索引），
 *   按真实 rowid 语义核对；`false` 表示主键有自己的一条唯一索引（列名 / 排序规则照常比对）；
 * - 非唯一的普通查询索引不改变唯一性 / 去重语义，不作为结构等价证据，也不据此拒绝。
 *
 * v3 / v4 的差异**只有 `asset_cards`**（v4 只加 5 列），因此该表在两个版本里各自独立声明；
 * 其余表共用本常量。**任何未来版本的差异都必须新增独立条目**，不得修改本共用常量去「顺便」
 * 适配新版本（那会让旧版本契约静默放宽）。
 */
const TABLE_STRUCTURE_COMMON = Object.freeze({
  // ---------------- 核心会计表（db.mjs） ----------------
  account_sets: {
    columns: {
      id: "INTEGER",
      name: "TEXT NOT NULL",
      taxpayer_type: "TEXT NOT NULL DEFAULT '小规模纳税人'",
      accounting_standard: "TEXT NOT NULL DEFAULT '小企业会计准则'",
      start_period: "TEXT NOT NULL",
      created_at: "TEXT NOT NULL",
    },
    primaryKey: ["id"],
    rowidAlias: true,
    unique: [],
    foreignKeys: [],
  },
  accounts: {
    columns: {
      id: "INTEGER",
      account_set_id: "INTEGER NOT NULL",
      code: "TEXT NOT NULL",
      name: "TEXT NOT NULL",
      category: "TEXT NOT NULL",
      direction: "TEXT NOT NULL",
      contra: "INTEGER NOT NULL DEFAULT 0",
      is_leaf: "INTEGER NOT NULL DEFAULT 1",
    },
    primaryKey: ["id"],
    rowidAlias: true,
    unique: [uniqueConstraint("u", collationKey("account_set_id"), collationKey("code"))],
    foreignKeys: [{ from: ["account_set_id"], table: "account_sets", to: ["id"] }],
  },
  opening_balances: {
    columns: {
      account_set_id: "INTEGER NOT NULL",
      code: "TEXT NOT NULL",
      debit: "REAL NOT NULL DEFAULT 0",
      credit: "REAL NOT NULL DEFAULT 0",
    },
    primaryKey: ["account_set_id", "code"],
    rowidAlias: false,
    unique: [uniqueConstraint("pk", collationKey("account_set_id"), collationKey("code"))],
    foreignKeys: [{ from: ["account_set_id"], table: "account_sets", to: ["id"] }],
  },
  periods: {
    columns: {
      account_set_id: "INTEGER NOT NULL",
      period: "TEXT NOT NULL",
      status: "TEXT NOT NULL DEFAULT 'open'",
    },
    primaryKey: ["account_set_id", "period"],
    rowidAlias: false,
    unique: [uniqueConstraint("pk", collationKey("account_set_id"), collationKey("period"))],
    foreignKeys: [{ from: ["account_set_id"], table: "account_sets", to: ["id"] }],
  },
  vouchers: {
    columns: {
      id: "INTEGER",
      account_set_id: "INTEGER NOT NULL",
      period: "TEXT NOT NULL",
      voucher_date: "TEXT NOT NULL",
      word: "TEXT NOT NULL DEFAULT '记'",
      number: "INTEGER NOT NULL",
      summary: "TEXT",
      status: "TEXT NOT NULL DEFAULT 'draft'",
      created_at: "TEXT NOT NULL",
      kind: "TEXT NOT NULL DEFAULT 'normal'",
    },
    primaryKey: ["id"],
    rowidAlias: true,
    unique: [],
    foreignKeys: [{ from: ["account_set_id"], table: "account_sets", to: ["id"] }],
  },
  voucher_entries: {
    columns: {
      id: "INTEGER",
      voucher_id: "INTEGER NOT NULL",
      line_no: "INTEGER NOT NULL",
      code: "TEXT NOT NULL",
      summary: "TEXT",
      debit: "REAL NOT NULL DEFAULT 0",
      credit: "REAL NOT NULL DEFAULT 0",
    },
    primaryKey: ["id"],
    rowidAlias: true,
    unique: [],
    foreignKeys: [{ from: ["voucher_id"], table: "vouchers", to: ["id"] }],
  },
  asset_depreciation_runs: {
    columns: {
      id: "INTEGER",
      account_set_id: "INTEGER NOT NULL",
      asset_id: "INTEGER NOT NULL",
      period: "TEXT NOT NULL",
      amount: "REAL NOT NULL",
      voucher_id: "INTEGER",
      created_at: "TEXT NOT NULL",
    },
    primaryKey: ["id"],
    rowidAlias: true,
    unique: [uniqueConstraint("u", collationKey("account_set_id"), collationKey("asset_id"),
      collationKey("period"))],
    foreignKeys: [
      { from: ["account_set_id"], table: "account_sets", to: ["id"] },
      { from: ["asset_id"], table: "asset_cards", to: ["id"] },
    ],
  },

  // ---------------- 迁移 / 备份记录（import-storage.mjs） ----------------
  schema_migrations: {
    columns: { version: "INTEGER", applied_at: "TEXT NOT NULL", note: "TEXT" },
    primaryKey: ["version"],
    rowidAlias: true,
    unique: [],
    foreignKeys: [],
  },
  schema_backups: {
    columns: {
      id: "INTEGER",
      version: "INTEGER NOT NULL",
      path: "TEXT NOT NULL",
      created_at: "TEXT NOT NULL",
      bytes: "INTEGER",
      integrity: "TEXT NOT NULL DEFAULT 'ok'",
      note: "TEXT",
    },
    primaryKey: ["id"],
    rowidAlias: true,
    unique: [],
    foreignKeys: [],
  },

  // ---------------- 导入表（schema v3） ----------------
  import_enterprise_account_sets: {
    columns: {
      enterprise_key: "TEXT",
      enterprise_name: "TEXT NOT NULL DEFAULT ''",
      account_set_id: "INTEGER NOT NULL",
      bound_at: "TEXT NOT NULL",
      bound_by: "TEXT NOT NULL DEFAULT 'import'",
    },
    primaryKey: ["enterprise_key"],
    rowidAlias: false,
    unique: [uniqueConstraint("pk", collationKey("enterprise_key")),
      uniqueConstraint("u", collationKey("account_set_id"))],
    foreignKeys: [{ from: ["account_set_id"], table: "account_sets", to: ["id"] }],
  },
  import_source_bindings: {
    columns: {
      id: "INTEGER",
      source_system: "TEXT NOT NULL",
      enterprise_key: "TEXT NOT NULL",
      enterprise_name: "TEXT NOT NULL DEFAULT ''",
      bound_at: "TEXT NOT NULL",
      bound_by: "TEXT NOT NULL DEFAULT 'import'",
    },
    primaryKey: ["id"],
    rowidAlias: true,
    unique: [uniqueConstraint("u", collationKey("source_system"), collationKey("enterprise_key"))],
    foreignKeys: [{
      from: ["enterprise_key"], table: "import_enterprise_account_sets", to: ["enterprise_key"],
    }],
  },
  import_batches: {
    columns: {
      batch_id: "TEXT",
      source_system: "TEXT NOT NULL",
      enterprise_key: "TEXT NOT NULL",
      mode: "TEXT NOT NULL",
      account_set_id: "INTEGER",
      content_fingerprint: "TEXT NOT NULL",
      status: "TEXT NOT NULL",
      attempts: "INTEGER NOT NULL DEFAULT 1",
      created_at: "TEXT NOT NULL",
      updated_at: "TEXT NOT NULL",
      result_json: "TEXT NOT NULL DEFAULT '{}'",
      error_code: "TEXT",
      error_message: "TEXT",
    },
    primaryKey: ["batch_id"],
    rowidAlias: false,
    unique: [uniqueConstraint("pk", collationKey("batch_id"))],
    foreignKeys: [{ from: ["account_set_id"], table: "account_sets", to: ["id"] }],
  },
  import_voucher_sources: {
    columns: {
      id: "INTEGER",
      source_system: "TEXT NOT NULL",
      enterprise_key: "TEXT NOT NULL",
      source_voucher_id: "TEXT NOT NULL",
      account_set_id: "INTEGER NOT NULL",
      voucher_id: "INTEGER NOT NULL",
      voucher_fingerprint: "TEXT NOT NULL DEFAULT ''",
      content_fingerprint: "TEXT NOT NULL",
      batch_id: "TEXT NOT NULL",
      created_at: "TEXT NOT NULL",
    },
    primaryKey: ["id"],
    rowidAlias: true,
    unique: [uniqueConstraint("u", collationKey("source_system"), collationKey("enterprise_key"),
      collationKey("source_voucher_id"))],
    foreignKeys: [{ from: ["account_set_id"], table: "account_sets", to: ["id"] }],
  },
  import_batch_vouchers: {
    columns: {
      id: "INTEGER",
      batch_id: "TEXT NOT NULL",
      source_system: "TEXT NOT NULL",
      enterprise_key: "TEXT NOT NULL",
      source_voucher_id: "TEXT NOT NULL",
      account_set_id: "INTEGER NOT NULL",
      voucher_id: "INTEGER NOT NULL",
      content_fingerprint: "TEXT NOT NULL",
      action: "TEXT NOT NULL",
      created_at: "TEXT NOT NULL",
    },
    primaryKey: ["id"],
    rowidAlias: true,
    unique: [uniqueConstraint("u", collationKey("batch_id"), collationKey("source_voucher_id"))],
    foreignKeys: [{ from: ["account_set_id"], table: "account_sets", to: ["id"] }],
  },
});

/** 列规范解析：`"<TYPE>[ NOT NULL][ DEFAULT <literal>]"`（默认值必须在末尾，与 DDL 书写一致）。 */
const parseColumnSpec = (spec) => {
  const match = /\s+DEFAULT\s+(.+)$/.exec(spec);
  const defaultText = match ? match[1].trim() : null;
  const head = match ? spec.slice(0, match.index) : spec;
  const notNull = /\bNOT NULL\b/.test(head);
  const type = head.replace(/\s+NOT\s+NULL\s*$/, "").trim();
  return { type, notNull, default: defaultText };
};

/**
 * 资产卡片（`asset_cards`）在 v3 / v4 的**独立列契约**（两份都写全，不用 spread 继承，
 * 避免以后改一份就静默改变另一个版本）。
 * v4 的 5 列来自 import-storage.mjs 的 `addColumnIfMissing`（只加列，旧行语义不变），
 * 因此默认值必须与真实 DDL 逐字一致：可空 `TEXT` / `REAL NOT NULL DEFAULT 0` /
 * `TEXT NOT NULL DEFAULT 'booked'` / `TEXT NOT NULL DEFAULT ''` / `TEXT NOT NULL DEFAULT 'purchase'`。
 */
const ASSET_CARDS_COLUMNS_V3 = Object.freeze({
  id: "INTEGER",
  account_set_id: "INTEGER NOT NULL",
  kind: "TEXT NOT NULL DEFAULT 'fixed'",
  name: "TEXT NOT NULL",
  original_cost: "REAL NOT NULL",
  residual_rate: "REAL NOT NULL DEFAULT 0.05",
  useful_life_months: "INTEGER NOT NULL",
  start_period: "TEXT NOT NULL",
  asset_account: "TEXT NOT NULL",
  accum_account: "TEXT NOT NULL",
  expense_account: "TEXT NOT NULL DEFAULT '5602'",
  created_at: "TEXT NOT NULL",
});
const ASSET_CARDS_COLUMNS_V4 = Object.freeze({
  id: "INTEGER",
  account_set_id: "INTEGER NOT NULL",
  kind: "TEXT NOT NULL DEFAULT 'fixed'",
  name: "TEXT NOT NULL",
  original_cost: "REAL NOT NULL",
  residual_rate: "REAL NOT NULL DEFAULT 0.05",
  useful_life_months: "INTEGER NOT NULL",
  start_period: "TEXT NOT NULL",
  asset_account: "TEXT NOT NULL",
  accum_account: "TEXT NOT NULL",
  expense_account: "TEXT NOT NULL DEFAULT '5602'",
  created_at: "TEXT NOT NULL",
  acquired_period: "TEXT",
  opening_accumulated: "REAL NOT NULL DEFAULT 0",
  ledger_status: "TEXT NOT NULL DEFAULT 'booked'",
  ledger_note: "TEXT NOT NULL DEFAULT ''",
  origin: "TEXT NOT NULL DEFAULT 'purchase'",
});

const assetCardsTable = (columns) => Object.freeze({
  columns,
  primaryKey: ["id"],
  rowidAlias: true,
  unique: [],
  foreignKeys: [{ from: ["account_set_id"], table: "account_sets", to: ["id"] }],
});

/** schema v3 完整结构契约（LOCAL-01 迁移后的真实结构）。 */
const STRUCTURE_V3 = Object.freeze({
  ...TABLE_STRUCTURE_COMMON,
  asset_cards: assetCardsTable(ASSET_CARDS_COLUMNS_V3),
});

/** schema v4 完整结构契约（LOCAL-02：v3 + `asset_cards` 5 个补项列，表集合不变）。 */
const STRUCTURE_V4 = Object.freeze({
  ...TABLE_STRUCTURE_COMMON,
  asset_cards: assetCardsTable(ASSET_CARDS_COLUMNS_V4),
});

/** 版本 -> 独立结构契约。不在本表里的版本一律拒绝（更旧 outdated / 更新 unsupported）。 */
const STRUCTURE_V5 = Object.freeze({
  ...STRUCTURE_V4,
  // 历史 v5 快照可无此表。存在时，按同一套主键、外键及备份内容摘要校验。
  voucher_correction_claims: {
    columns: { account_set_id: "INTEGER NOT NULL", claim_key: "TEXT NOT NULL", voucher_id: "INTEGER NOT NULL" },
    primaryKey: ["account_set_id", "claim_key"],
    rowidAlias: false,
    unique: [uniqueConstraint("pk", collationKey("account_set_id"), collationKey("claim_key"))],
    foreignKeys: [
      { from: ["account_set_id"], table: "account_sets", to: ["id"] },
      { from: ["voucher_id"], table: "vouchers", to: ["id"] },
    ],
  },
  account_sets: {
    ...TABLE_STRUCTURE_COMMON.account_sets,
    columns: {
      ...TABLE_STRUCTURE_COMMON.account_sets.columns,
      accounting_profile_id: "TEXT NOT NULL DEFAULT 'legacy-small-coa-v1'",
    },
  },
});
const STRUCTURES_BY_VERSION = Object.freeze({ 3: STRUCTURE_V3, 4: STRUCTURE_V4, 5: STRUCTURE_V5 });

/**
 * 本模块契约里出现过的全部默认值文本。拒绝明细里只回显**这些**值（或 `nonstandard`），
 * 因此伪造默认值时不会把任意业务文本（如企业名称）带进错误输出。
 */
const KNOWN_DEFAULT_LITERALS = new Set(
  Object.values(STRUCTURES_BY_VERSION)
    .flatMap((structure) => Object.values(structure))
    .flatMap((table) => Object.values(table.columns))
    .map((spec) => parseColumnSpec(spec).default)
    .filter((value) => value !== null),
);

/** 当前支持的所有版本都要必需的表集合（v3 / v4 表集合相同：v4 只加列）。 */
const REQUIRED_TABLES = Object.freeze([
  ...CORE_ACCOUNTING_TABLES,
  ...IMPORT_SCHEMA_TABLES,
]);

/** SQLite 可能出现的 journal mode（清单里只做规范范围校验）。 */
const JOURNAL_MODES = Object.freeze(["delete", "truncate", "persist", "memory", "wal", "off"]);

/** SQLite WAL 的附属文件；这些文件出现在备份 / 目标目录即意味着快照不独立。 */
const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"];

const BUSY_TIMEOUT_MS = 5000;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_DETAIL_ITEMS = 5;
const HASH_CHUNK = 1024 * 1024;

// ------------------------------------------------------------------ 结果 / 错误
const okResult = (fields = {}) => ({ ok: true, status: "ok", code: null, details: null, ...fields });
const rejected = (code, details = null, fields = {}) =>
  ({ ok: false, status: "rejected", code, details: details ?? null, ...fields });
const internalFailure = () => ({ ok: false, status: "failed", code: "internal_error", details: null });

/** 领域内可预期失败：携带稳定 code，绝不把 SQLite message / 堆栈带给调用方。 */
function expected(code, details = null) {
  const error = new Error(code);
  error.expected = true;
  error.code = code;
  error.details = details ?? null;
  return error;
}

const asFailure = (error, fallbackCode = "internal_error") => {
  if (error && error.expected) return rejected(error.code, error.details);
  return internalFailure();
};

/** 源库入口专用的失败折叠：把 SQLite errcode 映射成稳定 code，其它一律 internal_error。 */
const asSourceFailure = (error) => {
  if (error && error.expected) return rejected(error.code, error.details);
  const code = sqliteCode(error, {
    busy: "source_busy",
    unreadable: "source_not_database",
    readonly: "source_readonly_blocked",
  });
  return code ? rejected(code) : internalFailure();
};

// ------------------------------------------------------------------ 路径工具
const isSamePath = (a, b) => (process.platform === "win32"
  ? String(a).toLowerCase() === String(b).toLowerCase()
  : String(a) === String(b));

const sidecarsOf = (filePath) => SIDECAR_SUFFIXES.map((suffix) => `${filePath}${suffix}`);

const lstatOrNull = (filePath) => {
  try { return fs.lstatSync(filePath); } catch { return null; }
};

const realpathOrNull = (filePath) => {
  try { return fs.realpathSync(filePath); } catch { return null; }
};

const digestFile = (filePath) => {
  const hash = createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK);
    let bytes = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      bytes += read;
      hash.update(buffer.subarray(0, read));
    }
    return { sha256: hash.digest("hex"), bytes };
  } finally {
    fs.closeSync(fd);
  }
};

const sha256Text = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const isSha256 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const randomTag = () => randomBytes(6).toString("hex");

/**
 * 解析「将被创建」的新目录。规则：
 * - 输入必须是非空字符串，且最后一节不是 `.` / `..`；
 * - 父目录必须存在且是真实目录（不递归建父目录，避免误建到意外位置）；
 * - 目标本身不得已存在：符号链接 / 目录 / 文件一律拒绝，绝不覆盖；
 * - 目标路径一律按**父目录真实路径**拼装，避免经符号链接 / junction 写到别名位置。
 */
function prepareNewDirectory(input, kind, publishedName = null) {
  if (typeof input !== "string" || !input.trim()) return { error: `${kind}_required` };
  const resolved = resolve(input);
  const leaf = basename(resolved);
  if (!leaf || leaf === "." || leaf === "..") return { error: `${kind}_invalid` };
  let parentReal;
  try {
    parentReal = fs.realpathSync(dirname(resolved));
    if (!fs.statSync(parentReal).isDirectory()) return { error: `${kind}_parent_missing` };
  } catch {
    return { error: `${kind}_parent_missing` };
  }
  const full = join(parentReal, leaf);
  const existing = lstatOrNull(full);
  if (existing) {
    if (existing.isSymbolicLink()) return { error: `${kind}_alias` };
    if (existing.isDirectory() && publishedName) {
      // 只有未完成标记 / 临时文件、且没有已发布成果的目录：给出可操作的「未完成」而不是笼统的「已存在」。
      let entries = [];
      try { entries = fs.readdirSync(full); } catch { entries = []; }
      const incomplete = entries.some((name) => name === BACKUP_INCOMPLETE_MARKER
        || name === RESTORE_INCOMPLETE_MARKER
        || name.startsWith(PARTIAL_PREFIX));
      if (incomplete && !entries.includes(publishedName)) return { error: `${kind}_incomplete` };
    }
    return { error: `${kind}_exists` };
  }
  return { path: full, parent: parentReal };
}

/**
 * 源库路径规则：
 * - 必须存在且是普通文件；
 * - 不得是符号链接、硬链接别名（nlink>1）或经符号链接 / junction 的路径（realpath≠resolve），
 *   否则备份来源不可追溯；不得指向 `-wal` / `-shm` / `-journal` 附属文件；
 * - 0 字节文件直接拒绝（不是可用 SQLite 库）。
 */
function examineDatabasePath(input) {
  if (typeof input !== "string" || !input.trim()) return { error: "db_path_required" };
  const resolved = resolve(input);
  const leaf = basename(resolved);
  if (!leaf) return { error: "source_missing" };
  if (SIDECAR_SUFFIXES.some((suffix) => leaf.toLowerCase().endsWith(suffix))) return { error: "source_sidecar" };
  const lst = lstatOrNull(resolved);
  if (!lst) return { error: "source_missing" };
  if (lst.isSymbolicLink()) return { error: "source_alias" };
  if (!lst.isFile()) return { error: "source_not_file" };
  let real;
  try { real = fs.realpathSync(resolved); } catch { return { error: "source_missing" }; }
  if (!isSamePath(real, resolved)) return { error: "source_alias" };
  let stat;
  try { stat = fs.statSync(resolved); } catch { return { error: "source_missing" }; }
  if (stat.nlink > 1) return { error: "source_alias" };
  if (stat.size === 0) return { error: "source_empty" };
  return { path: resolved, bytes: stat.size };
}

/** 计划写入的目标文件不得与源库自身或其附属文件是同一路径。 */
function conflictsWithSource(plannedFiles, sourcePath) {
  const banned = [sourcePath, ...sidecarsOf(sourcePath)];
  return plannedFiles.some((planned) => banned.some((item) => isSamePath(item, planned)));
}

const isInside = (child, parent) => {
  const normalize = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  const c = normalize(resolve(child));
  const p = normalize(resolve(parent));
  if (c === p) return true;
  return c.startsWith(p.endsWith("\\") || p.endsWith("/") ? p : `${p}${process.platform === "win32" ? "\\" : "/"}`);
};

/** 只清理本次调用自己创建的条目；目录仅在已空时删除。 */
function removeCreated(directory, names, { removeDirectory }) {
  for (const name of names) {
    try { fs.rmSync(join(directory, name), { force: true, recursive: true }); } catch { /* 尽力清理 */ }
  }
  if (!removeDirectory) return { directoryRemoved: false };
  try { fs.rmdirSync(directory); return { directoryRemoved: true }; } catch { return { directoryRemoved: false }; }
}

/** 从「本次已创建条目」清单里移除一项（发布 rename 成功后调用）。 */
function forgetCreated(created, name) {
  const index = created.indexOf(name);
  if (index >= 0) created.splice(index, 1);
}

// ------------------------------------------------------------------ 耐久性（fsync）
/** 对已写入的文件内容执行 fsync；失败一律以稳定 code 拒绝（绝不当成已耐久）。 */
function syncFile(filePath, code) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r+");
    fs.fsyncSync(fd);
  } catch {
    throw expected(code);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 忽略此处异常 */ } }
  }
}

/** 写文件 + fsync（`wx` 独占，绝不覆盖既有文件）。 */
function writeSyncedFile(filePath, text, code) {
  let fd;
  try {
    fd = fs.openSync(filePath, "wx");
    fs.writeFileSync(fd, text, "utf8");
    fs.fsyncSync(fd);
  } catch {
    throw expected(code);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 忽略此处异常 */ } }
  }
}

/**
 * 目录项耐久性：POSIX 下 fsync 目录，Windows 无法对目录 fsync（如实返回 unsupported）。
 * 结果只用于如实汇报边界，不把不支持平台说成已耐久。
 */
function syncDirectory(directory) {
  if (process.platform === "win32") return { supported: false, synced: false };
  let fd;
  try {
    fd = fs.openSync(directory, "r");
    fs.fsyncSync(fd);
    return { supported: true, synced: true };
  } catch {
    return { supported: true, synced: false };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 忽略此处异常 */ } }
  }
}

const durabilityReport = (directoryState) => ({
  fileContentsSynced: true,
  directoryEntrySynced: directoryState.synced === true,
  directoryEntrySyncSupported: directoryState.supported === true,
});

// ------------------------------------------------------------------ 数据库事实
const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

const readAppVersion = (() => {
  let cached;
  return () => {
    if (cached !== undefined) return cached;
    try {
      const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
      cached = typeof pkg?.version === "string" && pkg.version ? pkg.version : "unknown";
    } catch {
      cached = "unknown";
    }
    return cached;
  };
})();

/** 把 SQLite errcode 映射成稳定 code；其它返回 null。 */
function sqliteCode(error, { busy, unreadable, readonly }) {
  const errcode = Number(error?.errcode ?? 0);
  const primary = errcode & 0xff;
  if (primary === 5 || primary === 6) return busy;
  if (primary === 11 || primary === 26) return unreadable;
  // 8 = SQLITE_READONLY（含 264 READONLY_RECOVERY）：只读打开需要写 -shm / 恢复 WAL 索引，
  // 本模块不会为了备份去写源库；此时要求操作者先用产品真实入口打开一次再备份。
  if (primary === 8) return readonly;
  return null;
}

function openDatabase(filePath, { readOnly }) {
  try {
    const conn = new DatabaseSync(filePath, { readOnly, timeout: BUSY_TIMEOUT_MS });
    conn.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    return conn;
  } catch (error) {
    const code = sqliteCode(error, {
      busy: "source_busy",
      unreadable: "source_not_database",
      readonly: "source_readonly_blocked",
    });
    throw expected(code ?? "source_unreadable");
  }
}

const pragmaRows = (conn, sql) => conn.prepare(sql).all().map((row) => Object.values(row)[0]);

function integrityState(conn) {
  const values = pragmaRows(conn, "PRAGMA integrity_check").map((value) => String(value));
  if (values.length === 0) return { ok: false, reason: "empty" };
  const unexpected = values.filter((value) => value.toLowerCase() !== "ok");
  return unexpected.length ? { ok: false, reason: "not_ok", count: unexpected.length } : { ok: true };
}

function foreignKeyState(conn) {
  const rows = conn.prepare("PRAGMA foreign_key_check").all();
  if (!rows.length) return { ok: true };
  const tables = [...new Set(rows.map((row) => String(row.table ?? "unknown")))].sort().slice(0, MAX_DETAIL_ITEMS);
  return { ok: false, count: rows.length, tables };
}

function tableNames(conn) {
  return conn
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((row) => String(row.name));
}

/** 单行规范序列化：键排序、BLOB 转 base64、BigInt 显式标注，保证同一库重复计算结果稳定。 */
function canonicalRow(row) {
  const parts = [];
  for (const key of Object.keys(row).sort()) {
    const value = row[key];
    if (typeof value === "bigint") parts.push([key, `bigint:${value}`]);
    else if (value instanceof Uint8Array) parts.push([key, `blob:${Buffer.from(value).toString("base64")}`]);
    else parts.push([key, value]);
  }
  return JSON.stringify(parts);
}

function tableFacts(conn, table) {
  const ident = quoteIdent(table);
  const rows = Number(conn.prepare(`SELECT COUNT(*) AS n FROM ${ident}`).get().n);
  const hash = createHash("sha256");
  let ordered = true;
  let statement;
  try {
    statement = conn.prepare(`SELECT * FROM ${ident} ORDER BY rowid`);
  } catch {
    ordered = false;
    statement = conn.prepare(`SELECT * FROM ${ident}`);
  }
  const collected = [];
  for (const row of statement.all()) {
    const text = canonicalRow(row);
    if (ordered) hash.update(`${text}\n`);
    else collected.push(text);
  }
  if (!ordered) {
    collected.sort();
    for (const text of collected) hash.update(`${text}\n`);
  }
  return { rows, digest: hash.digest("hex") };
}

function describeContent(conn, tables) {
  const tableMap = {};
  for (const table of tables) tableMap[table] = tableFacts(conn, table);
  const digest = sha256Text(tables.map((table) => `${table}|${tableMap[table].rows}|${tableMap[table].digest}`).join("\n"));
  return { digest, tables: tableMap };
}

// ------------------------------------------------------------------ 可选组件（bank v1 / core5 auxiliary v1）
/**
 * 已审查的组件注册表：名字 / 版本 / 表集合 / 完整结构契约。
 * 这里**不**按 `bank_*` 前缀或动态表名白名单放行：只有完整表集 + 版本内容 + 完整结构都符合
 * 注册表里的 v1 契约才被当成受支持组件。
 */
const COMPONENT_REGISTRY = Object.freeze({
  [REPORT_TRACE_COMPONENT]: REPORT_TRACE_CONTRACT,
 get 'business-memory'(){return businessMemoryComponentContract(1)},
 'restore-control':Object.freeze({name:'restore-control',version:1,tables:RESTORE_CONTROL_TABLES,structure:RESTORE_CONTROL_SQL}),
  get 'local-batch'(){return Object.freeze({name:LOCAL_BATCH_COMPONENT,version:3,tables:LOCAL_BATCH_TABLES,structure:{versions:[1,2,3]}})},
  get 'business-audit'(){return Object.freeze({name:AUDIT_COMPONENT,version:2,tables:AUDIT_TABLES,structure:{versions:[1,2]}})},
  get auxiliary() { return Object.freeze({name: "auxiliary", version: 2, tables: AUX_TABLES, structure: AUX_COMPONENT_STRUCTURE}); },
  bank: Object.freeze({
    name: BANK_COMPONENT_STRUCTURE.name,
    version: BANK_COMPONENT_STRUCTURE.version,
    tables: Object.freeze([...BANK_TABLES].sort()),
    structure: BANK_COMPONENT_STRUCTURE,
  }),
});

const tableColumnFacts = (conn, table) => conn.prepare("SELECT * FROM pragma_table_info(?)").all(table)
  .sort((a, b) => Number(a.cid) - Number(b.cid))
  .map((column) => ({
    name: String(column.name),
    type: String(column.type ?? ""),
    notNull: Number(column.notnull) === 1,
    pk: Number(column.pk),
    defaultLiteral: column.dflt_value === null || column.dflt_value === undefined
      ? null : String(column.dflt_value),
  }));

const tableIndexFacts = (conn, table) => conn.prepare("SELECT * FROM pragma_index_list(?)").all(table)
  .map((index) => {
    const name = String(index.name);
    const row = conn.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name);
    return {
      name,
      unique: Number(index.unique) === 1,
      partial: Number(index.partial) === 1,
      origin: String(index.origin ?? ""),
      columns: conn.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").all(name)
        .map((column) => String(column.name)),
      where: canonicalSqlCondition(indexWherePredicate(row?.sql)),
    };
  })
  .sort((a, b) => a.name.localeCompare(b.name));

const tableForeignKeyFacts = (conn, table) => {
  const rows = conn.prepare("SELECT * FROM pragma_foreign_key_list(?)").all(table)
    .sort((a, b) => Number(a.id) - Number(b.id) || Number(a.seq) - Number(b.seq));
  const grouped = new Map();
  for (const row of rows) {
    const id = String(row.id);
    if (!grouped.has(id)) {
      grouped.set(id, {
        refTable: String(row.table),
        onDelete: String(row.on_delete ?? "NO ACTION").toUpperCase(),
        onUpdate: String(row.on_update ?? "NO ACTION").toUpperCase(),
        match: String(row.match ?? "NONE").toUpperCase(),
        rows: [],
      });
    }
    grouped.get(id).rows.push({ seq: Number(row.seq), from: String(row.from), to: row.to === null || row.to === undefined ? null : String(row.to) });
  }
  return [...grouped.values()].map((group) => {
    const ordered = group.rows.sort((a, b) => a.seq - b.seq);
    return {
      columns: ordered.map((entry) => entry.from),
      refTable: group.refTable,
      refColumns: ordered.map((entry) => entry.to),
      onDelete: group.onDelete,
      onUpdate: group.onUpdate,
      match: group.match,
    };
  });
};

const componentObjectFacts = (conn, tableSet) => conn.prepare(
  "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('trigger','view') ORDER BY type, name",
).all()
  .filter((object) => tableSet.has(String(object.tbl_name ?? ""))
    || /^bank_/i.test(String(object.name ?? ""))
    || /\bbank_[a-z0-9_]+\b/i.test(String(object.sql ?? "")))
  .map((object) => ({
    type: String(object.type),
    name: String(object.name),
    table: String(object.tbl_name ?? ""),
    sql: String(object.sql ?? ""),
  }));

/** 只读读取组件版本表内容；列缺失时给结构化状态而不是抛原始 SQL 错误。 */
function componentVersionState(conn, tables) {
  const table = "bank_component_migrations";
  if (!tables.includes(table)) return { readable: false, reason: "table_missing", columns: [], rows: [] };
  const columns = conn.prepare("SELECT * FROM pragma_table_info(?)").all(table).map((column) => String(column.name));
  if (!columns.includes("version")) return { readable: false, reason: "version_column_missing", columns, rows: [] };
  const selected = ["version", "applied_at", "note"].filter((name) => columns.includes(name));
  const rows = conn.prepare(`SELECT ${selected.join(", ")} FROM ${table} ORDER BY version`).all()
    .map((row) => ({
      version: Number(row.version),
      appliedAt: row.applied_at === undefined ? undefined : row.applied_at,
      note: row.note === undefined ? undefined : row.note,
    }));
  return { readable: true, reason: null, columns, rows };
}

/**
 * 组件索引的**完整键事实**（只用于结构校验，不写进清单结构摘要）。
 * 逐键给出 `seqno` / 列名 / collation / 方向 / 表达式 / rowid，并保留 `unique` / `partial` /
 * 真实谓词 / `origin` / 名字。单独一份（而不是改 `tableIndexFacts`）是为了不改动已存在健康
 * 内部 bank 备份的 `structureDigest` 定义：旧备份仍可验证，而严格校验由本函数提供。
 */
const componentIndexKeyFacts = (conn, table) => conn.prepare("SELECT * FROM pragma_index_list(?) ORDER BY name").all(table)
  .map((index) => {
    const name = String(index.name);
    const row = conn.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name);
    const keys = conn.prepare("SELECT * FROM pragma_index_xinfo(?) ORDER BY seqno").all(name)
      .filter((entry) => Number(entry.key) === 1)
      .map((entry) => ({
        seqno: Number(entry.seqno),
        name: entry.name === null || entry.name === undefined ? null : String(entry.name),
        expression: Number(entry.cid) === -2,
        rowid: Number(entry.cid) === -1,
        collation: reportCollation(entry.coll),
        desc: Number(entry.desc) === 1,
      }));
    return {
      name,
      unique: Number(index.unique) === 1,
      partial: Number(index.partial) === 1,
      origin: reportOrigin(index.origin),
      keys,
      columns: keys.map((key) => key.name),
      where: canonicalSqlCondition(indexWherePredicate(row?.sql)),
    };
  })
  .sort((a, b) => a.name.localeCompare(b.name));

/**
 * 组件索引契约比对：名字 / 来源 / 列序 / UNIQUE / partial / 真实谓词 / 逐键
 * （seqno 顺序 + collation + 方向 + 表达式 + rowid）；数量 / 额外 / 缺失 / 顶替全部拒绝。
 * 不针对某个具体索引名特判：一条正常产品 DDL 必须全部通过，任何一条键语义漂移都必须拒绝。
 */
function componentIndexProblems(conn, contract, tableSet) {
  const problems = [];
  const expectedByTable = new Map();
  for (const want of contract.structure.indexes) {
    const list = expectedByTable.get(want.table) ?? [];
    list.push(want);
    expectedByTable.set(want.table, list);
  }
  const contractKeys = (want) => (want.keys ?? want.columns.map((column) => ({
    column, collation: "BINARY", desc: false, expression: false, rowid: false,
  })));
  const sameKeys = (actualKeys, wantedKeys) => actualKeys.length === wantedKeys.length
    && actualKeys.every((key, position) => {
      const want = wantedKeys[position];
      const wantExpression = want.expression === true;
      const wantName = want.column ?? want.name ?? null;
      return key.seqno === position
        && key.expression === wantExpression
        && key.rowid === (want.rowid === true)
        && key.name === (wantExpression || wantName === null ? null : String(wantName))
        && key.collation === reportCollation(want.collation ?? "BINARY")
        && key.desc === (want.desc === true);
    });
  for (const table of contract.tables) {
    if (!tableSet.has(table)) continue;
    const wants = expectedByTable.get(table) ?? [];
    const actual = componentIndexKeyFacts(conn, table);
    const used = new Set();
    for (const want of wants) {
      const wantWhere = canonicalSqlCondition(want.where);
      const wantKeys = contractKeys(want);
      const signature = (index) => index.origin === want.origin && index.unique === want.unique
        && index.partial === want.partial && index.where === wantWhere
        && sameKeys(index.keys, wantKeys);
      const match = want.index
        ? actual.find((index) => index.name === want.index)
        : actual.find((index) => index.origin === want.origin && signature(index));
      if (!match) {
        problems.push({
          kind: "component_index_missing",
          component: contract.name,
          table,
          index: want.index ?? null,
          columns: [...want.columns],
          unique: want.unique,
          partial: want.partial,
          where: want.where ?? null,
          origin: want.origin ?? null,
        });
        continue;
      }
      used.add(match.name);
      if (!signature(match)) {
        problems.push({
          kind: "component_index_mismatch",
          component: contract.name,
          table,
          index: match.name,
          expected: {
            columns: [...want.columns], unique: want.unique, partial: want.partial,
            where: want.where ?? null, origin: want.origin ?? null, keys: wantKeys,
          },
          actual: {
            columns: match.columns, unique: match.unique, partial: match.partial,
            where: match.where, origin: match.origin, keys: match.keys,
          },
        });
      }
    }
    for (const index of actual) {
      if (used.has(index.name)) continue;
      problems.push({
        kind: "component_index_unexpected",
        component: contract.name,
        table,
        index: index.name,
        columns: index.columns,
        unique: index.unique,
        origin: index.origin,
        keys: index.keys,
      });
    }
  }
  return problems;
}

/** 版本表 / 备份证据表的内容约束（不只是结构形状）。 */
function componentContentProblems(conn, contract, tableSet) {
  const problems = [];
  const version = componentVersionState(conn, [...tableSet]);
  if (!version.readable) {
    problems.push({
      kind: "component_version_table_corrupt",
      component: contract.name,
      reason: version.reason,
      columns: version.columns,
    });
  } else {
    const versions = version.rows.map((row) => row.version);
    const hasFuture = versions.some((value) => Number.isInteger(value) && value > contract.version);
    const exact = versions.length === 1 && versions[0] === contract.version;
    if (hasFuture) {
      problems.push({ kind: "component_version_future", component: contract.name, versions, target: contract.version });
    } else if (!exact) {
      problems.push({
        kind: "component_version_contradiction",
        component: contract.name,
        versions,
        target: contract.version,
        reason: versions.length === 1 ? "version_not_target" : "version_rows_not_exactly_one",
      });
    }
    if (exact) {
      const row = version.rows[0];
      if (typeof row.appliedAt !== "string" || !row.appliedAt || Number.isNaN(Date.parse(row.appliedAt))) {
        problems.push({ kind: "component_version_timestamp", component: contract.name });
      }
      if (row.note !== null && row.note !== undefined && typeof row.note !== "string") {
        problems.push({ kind: "component_version_note", component: contract.name });
      }
    }
  }

  const backupTable = "bank_component_backups";
  if (tableSet.has(backupTable)) {
    const columns = conn.prepare("SELECT * FROM pragma_table_info(?)").all(backupTable).map((column) => String(column.name));
    const required = ["version", "path", "bytes", "integrity", "created_at"];
    if (required.every((name) => columns.includes(name))) {
      const rows = conn.prepare(`SELECT ${required.join(", ")} FROM ${backupTable} ORDER BY id`).all();
      const badVersion = rows.filter((row) => {
        const value = Number(row.version);
        return !Number.isInteger(value) || value < 1 || value > contract.version;
      }).length;
      if (badVersion) problems.push({ kind: "component_backup_records_version", component: contract.name, count: badVersion });
      const badPath = rows.filter((row) => typeof row.path !== "string" || !row.path).length;
      if (badPath) problems.push({ kind: "component_backup_records_path", component: contract.name, count: badPath });
      const badBytes = rows.filter((row) => row.bytes !== null && row.bytes !== undefined
        && (!Number.isInteger(Number(row.bytes)) || Number(row.bytes) < 0)).length;
      if (badBytes) problems.push({ kind: "component_backup_records_bytes", component: contract.name, count: badBytes });
      const badIntegrity = rows.filter((row) => typeof row.integrity !== "string" || !row.integrity).length;
      if (badIntegrity) problems.push({ kind: "component_backup_records_integrity", component: contract.name, count: badIntegrity });
      const badTimestamp = rows.filter((row) => typeof row.created_at !== "string"
        || !row.created_at || Number.isNaN(Date.parse(row.created_at))).length;
      if (badTimestamp) problems.push({ kind: "component_backup_records_timestamp", component: contract.name, count: badTimestamp });
    }
  }
  return problems;
}

/**
 * 识别 / 校验可选组件。返回 `{present, name, version, tableSet, tables, problems}`。
 * 任何 `bank_*` 表出现即进入组件校验：必须完整表集 + 唯一 v1 版本 + 完整结构与索引 + 无未知触发器 / 视图。
 */
function inspectComponent(conn, tables) {
  const contract = COMPONENT_REGISTRY.bank;
  const actualTables = tables.filter((name) => name.startsWith("bank_")).sort();
  const tableSet = new Set(actualTables);
  const componentObjects = componentObjectFacts(conn, tableSet);
  if (!actualTables.length && !componentObjects.length) {
    return { present: false, name: contract.name, version: null, tableSet, tables: [], problems: [] };
  }
  const expected = contract.tables;
  const problems = [];
  const missing = expected.filter((table) => !tableSet.has(table));
  const unexpected = actualTables.filter((table) => !expected.includes(table));
  if (missing.length) problems.push({ kind: "component_tables_missing", component: contract.name, tables: missing.slice(0, MAX_DETAIL_ITEMS) });
  if (unexpected.length) problems.push({ kind: "component_tables_unexpected", component: contract.name, tables: unexpected.slice(0, MAX_DETAIL_ITEMS) });

  const versionState = componentVersionState(conn, actualTables);
  const version = versionState.readable && versionState.rows.length === 1
    && Number.isInteger(versionState.rows[0].version) ? versionState.rows[0].version : null;
  problems.push(...componentIndexProblems(conn, contract, tableSet));
  problems.push(...componentContentProblems(conn, contract, tableSet));
  for (const object of componentObjects) {
    problems.push({
      kind: object.type === "trigger" ? "component_trigger_unexpected" : "component_view_unexpected",
      component: contract.name,
      type: object.type,
      name: object.name,
      table: object.table,
    });
  }
  return { present: true, name: contract.name, version, tableSet, tables: actualTables, problems };
}

/** 组件结构的规范化事实（用于清单 structureDigest 绑定与 verify 重算）。 */
function componentStructureFacts(conn, contract, component) {
  const tables = contract.tables.map((table) => ({
    name: table,
    columns: component.tableSet.has(table) ? tableColumnFacts(conn, table) : [],
    primaryKey: component.tableSet.has(table)
      ? conn.prepare("SELECT * FROM pragma_table_info(?)").all(table)
        .filter((column) => Number(column.pk) > 0)
        .sort((a, b) => Number(a.pk) - Number(b.pk))
        .map((column) => String(column.name))
      : [],
    indexes: component.tableSet.has(table) ? tableIndexFacts(conn, table) : [],
    foreignKeys: component.tableSet.has(table) ? tableForeignKeyFacts(conn, table) : [],
  }));
  return {
    name: contract.name,
    version: component.version,
    tables,
    objects: componentObjectFacts(conn, component.tableSet),
  };
}

const componentStructureDigest = (conn, contract, component) =>
  sha256Text(JSON.stringify(componentStructureFacts(conn, contract, component)));

/** 组件内容摘要：只覆盖该组件的表，与全库内容摘要分开绑定。 */
function componentContentDigest(component, content) {
  const tables = [...component.tables].sort();
  return sha256Text(tables.map((table) => {
    const facts = content.tables[table];
    return `${table}|${facts ? facts.rows : 0}|${facts ? facts.digest : ""}`;
  }).join("\n"));
}

// ------------------------------------------------------------------ 真实结构校验
/**
 * 排序规则 token：只回显 SQLite 内置的三种，其它（自定义 / 伪造）统一报 `nonstandard`，
 * 因此拒绝明细里不会出现任意业务文本。
 */
const INDEX_COLLATIONS = new Set(["BINARY", "NOCASE", "RTRIM"]);
const reportCollation = (value) => {
  const text = String(value ?? "").toUpperCase();
  return INDEX_COLLATIONS.has(text) ? text : "nonstandard";
};
/** 索引来源 token（`pk` 主键 / `u` `UNIQUE` 约束 / `c` `CREATE [UNIQUE] INDEX`）。 */
const INDEX_ORIGINS = new Set(["pk", "u", "c"]);
const reportOrigin = (value) => {
  const text = String(value ?? "");
  return INDEX_ORIGINS.has(text) ? text : "nonstandard";
};
/** 表达式键列的固定 token（绝不回显索引表达式原文）。 */
const EXPRESSION_KEY = "expression";

/**
 * 读出表上**真实存在的唯一性索引**（`PRAGMA index_list` 的 unique / origin / partial +
 * `PRAGMA index_xinfo` 的 `seqno` / 键列 / 排序规则 / 方向 / 表达式 / rowid + `sqlite_master.sql`
 * 的部分索引谓词）：
 *  - `name`：真实索引名（`CREATE UNIQUE INDEX` 的命名索引与自动索引都有名字）；
 *  - `keys[].name`：键列名；表达式列没有列名，标 `expression: true`；
 *  - `keys[].collation`：键列实际使用的排序规则（`BINARY` / `NOCASE` / `RTRIM` / `nonstandard`）；
 *  - `keys[].desc`：是否 `DESC`；`keys[].seqno`：键列顺序（逐键比较，顺序不同就是另一条约束）；
 *  - `keys[].expression` / `keys[].rowid`：表达式键 / rowid 键（产品真实 DDL 都是普通列键）；
 *  - `partial` / `where`：是否 `WHERE` 部分索引 + 规范化后的真实谓词。
 * 只收 `unique=1` 的索引：它们决定「哪些业务写入必须被拒绝」（主键 / 唯一约束 / 跨批去重），
 * 普通（非唯一）索引只影响查询性能、不改变业务规则，因此不作为结构等价证据，也不据此拒绝
 * （真实 v1 的 `idx_import_bindings_set` 在 v2 重建 `import_source_bindings` 时已随旧表删除，
 * 不得按旧 DDL 要求它存在）。`origin=c` 的命名唯一索引与 `u` / `pk` 同列比对：
 * 额外 / 重复 / 语义不同的唯一索引一律参与拒绝。
 */
const uniqueIndexFacts = (conn, table) => {
  const facts = [];
  for (const index of conn.prepare("SELECT * FROM pragma_index_list(?)").all(table)) {
    if (Number(index.unique) !== 1) continue;
    const name = String(index.name);
    const row = conn.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name);
    const keys = conn.prepare("SELECT * FROM pragma_index_xinfo(?) ORDER BY seqno").all(name)
      .filter((entry) => Number(entry.key) === 1)
      .map((entry) => ({
        seqno: Number(entry.seqno),
        name: entry.name === null || entry.name === undefined ? null : String(entry.name),
        expression: Number(entry.cid) === -2,
        rowid: Number(entry.cid) === -1,
        collation: reportCollation(entry.coll),
        desc: Number(entry.desc) === 1,
      }));
    facts.push({
      name,
      origin: reportOrigin(index.origin),
      partial: Number(index.partial) === 1,
      where: canonicalSqlCondition(indexWherePredicate(row?.sql)),
      keys,
    });
  }
  return facts;
};

/** 键列名清单（表达式列用固定 token），用于拒绝明细，不回显表达式原文。 */
const keyColumnNames = (keys) => keys.map((key) => (key.expression ? EXPRESSION_KEY : String(key.name ?? EXPRESSION_KEY)));

/**
 * 期望的唯一性约束与真实索引是否**逐项同义**：来源 / 名字（若契约给出）/ `partial` 与真实谓词 /
 * 键列顺序（seqno）/ 列名 / 排序规则 / 方向 / 表达式 / rowid 都一致才算同一条约束。
 */
const uniqueIndexMatches = (actual, expected) => {
  const expectedPartial = expected.partial === true;
  if (actual.origin !== expected.origin) return false;
  if (actual.partial !== expectedPartial) return false;
  if (expected.index !== null && expected.index !== undefined && actual.name !== expected.index) return false;
  if (actual.where !== canonicalSqlCondition(expected.where)) return false;
  if (actual.keys.length !== expected.columns.length) return false;
  return actual.keys.every((key, position) => {
    const want = expected.columns[position];
    const wantExpression = want.expression === true;
    return key.seqno === position
      && key.expression === wantExpression
      && key.rowid === (want.rowid === true)
      && key.name === (wantExpression ? null : String(want.name))
      && key.collation === reportCollation(want.collation ?? "BINARY")
      && key.desc === (want.desc === true);
  });
};

/** 键列名相同（用于区分「约束缺失」与「约束在但比较规则 / 方向不同」）。 */
const sameUniqueColumns = (actual, expected) => actual.origin === expected.origin
  && (expected.index === null || expected.index === undefined || actual.name === expected.index)
  && actual.keys.length === expected.columns.length
  && actual.keys.every((key, position) => !key.expression && !key.rowid
    && key.name === String(expected.columns[position].name));

/**
 * 真实 rowid 语义核对：`INTEGER PRIMARY KEY` 只有在**确实是 rowid 别名**时才不另建主键索引。
 * 这里直接按 rowid 与主键列逐行比较；`WITHOUT ROWID` 表读不到 rowid（同样判为不符）。
 */
const rowidAliasMatches = (conn, table, column) => {
  try {
    const row = conn.prepare(
      `SELECT COUNT(*) AS n FROM ${quoteIdent(table)} WHERE rowid <> ${quoteIdent(column)}`,
    ).get();
    return Number(row?.n ?? 1) === 0;
  } catch {
    return false;
  }
};

/**
 * 真实 DDL 的外键动作契约（v3 与 v4 相同）：`db.mjs` / `import-storage.mjs` 里**所有**外键都写作
 * `REFERENCES <表>(<列>) ON DELETE CASCADE`（未声明 `ON UPDATE`，即 SQLite 默认 `NO ACTION`；
 * 匹配语义为默认 `NONE`）。这些动作是业务语义的一部分：改成 `NO ACTION` / `RESTRICT` 会让真实
 * 「删除账套」级联失败，改成 `SET NULL` / `SET DEFAULT` 会改写业务数据，都不是本产品结构。
 * 任何版本若出现不同动作的外键，必须在该外键条目上用 `actions` **逐条显式覆盖**，
 * 不得把比较放宽成「任一动作均可」或关闭外键检查。
 */
const REAL_FOREIGN_KEY_ACTIONS = Object.freeze({ onDelete: "CASCADE", onUpdate: "NO ACTION", match: "NONE" });

const foreignKeyActions = (fk) => ({ ...REAL_FOREIGN_KEY_ACTIONS, ...(fk.actions ?? {}) });
const foreignKeyTargetKey = (fk) => `${fk.from.join(",")}->${fk.table}(${fk.to.join(",")})`;

/**
 * 按 `PRAGMA foreign_key_list` 的 `id` 分组，读出每个外键的列组与删除 / 更新 / 匹配动作。
 * 多列外键按 `seq` 顺序聚合，因此比较的是**整个外键契约**，不会只比单个目标列。
 * 返回的是**每一个实际外键分组**（同一列组被声明两次就是两组），调用方必须逐组比对，
 * 不得按目标键折叠成 Map —— 否则后声明的动作会覆盖前一条，把重复外键伪装成兼容结构。
 */
const foreignKeyGroups = (conn, table) => {
  const rows = conn.prepare("SELECT * FROM pragma_foreign_key_list(?)").all(table)
    .sort((a, b) => Number(a.id) - Number(b.id) || Number(a.seq) - Number(b.seq));
  const grouped = new Map();
  for (const fk of rows) {
    const key = String(fk.id);
    if (!grouped.has(key)) {
      grouped.set(key, {
        table: String(fk.table),
        from: [],
        to: [],
        onDelete: String(fk.on_delete ?? "").toUpperCase(),
        onUpdate: String(fk.on_update ?? "").toUpperCase(),
        match: String(fk.match ?? "NONE").toUpperCase(),
      });
    }
    const entry = grouped.get(key);
    entry.from[Number(fk.seq)] = String(fk.from);
    entry.to[Number(fk.seq)] = fk.to === null || fk.to === undefined ? null : String(fk.to);
  }
  return [...grouped.values()];
};

/**
 * 默认值回显白名单：只回显本模块契约里的已知字面值，否则报告 `nonstandard`。
 * （伪造默认值时不会把任意业务文本带进错误输出。）
 */
const reportDefaultLiteral = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return KNOWN_DEFAULT_LITERALS.has(text) ? text : "nonstandard";
};

/**
 * 逐表校验列 / 类型 / NOT NULL / 默认值 / 主键（含 rowid 别名）/ 唯一性键完整语义 / 外键；
 * 返回问题清单（不含 SQL 与路径）。
 * `structure` 是**该版本自己的**结构契约（v3 或 v4），未在本契约里的表一律拒绝（未来组件）。
 */
function structureProblems(conn, tables, structure) {
  const problems = [];
  const missingTables = REQUIRED_TABLES.filter((table) => !tables.includes(table)).sort();
  if (missingTables.length) problems.push({ kind: "missing_tables", tables: missingTables.slice(0, MAX_DETAIL_ITEMS) });
  const unexpected = tables
    .filter((table) => !Object.prototype.hasOwnProperty.call(structure, table))
    .filter((table) => !table.startsWith("sqlite_"))
    .sort();
  if (unexpected.length) problems.push({ kind: "unexpected_tables", tables: unexpected.slice(0, MAX_DETAIL_ITEMS) });

  for (const [table, spec] of Object.entries(structure)) {
    if (!tables.includes(table)) continue;
    const columns = conn.prepare("SELECT * FROM pragma_table_info(?)").all(table).map((column) => ({
      name: String(column.name),
      type: String(column.type ?? ""),
      notNull: Number(column.notnull) === 1,
      pk: Number(column.pk),
      defaultLiteral: column.dflt_value === null || column.dflt_value === undefined
        ? null : String(column.dflt_value),
    }));
    const actualNames = columns.map((column) => column.name);
    const expectedNames = Object.keys(spec.columns);
    const missingColumns = expectedNames.filter((name) => !actualNames.includes(name));
    const unexpectedColumns = actualNames.filter((name) => !expectedNames.includes(name));
    if (missingColumns.length) problems.push({ kind: "missing_columns", table, columns: missingColumns.slice(0, MAX_DETAIL_ITEMS) });
    if (unexpectedColumns.length) {
      problems.push({ kind: "unexpected_columns", table, columns: unexpectedColumns.slice(0, MAX_DETAIL_ITEMS) });
    }
    for (const name of expectedNames) {
      const actual = columns.find((column) => column.name === name);
      if (!actual) continue;
      const want = parseColumnSpec(spec.columns[name]);
      if (actual.type.trim().toUpperCase() !== want.type.toUpperCase()) {
        problems.push({ kind: "column_type", table, column: name, expected: want.type });
      }
      if (actual.notNull !== want.notNull) problems.push({ kind: "column_not_null", table, column: name });
      // 默认值也是结构契约的一部分：`acquired_period` 从可空变成 NOT NULL DEFAULT ''、
      // `ledger_status` 默认值从 'booked' 改成别的值，都会让旧行 / 新行的业务语义静默改变。
      if (actual.defaultLiteral !== want.default) {
        problems.push({
          kind: "column_default",
          table,
          column: name,
          expected: reportDefaultLiteral(want.default),
          actual: reportDefaultLiteral(actual.defaultLiteral),
        });
      }
    }
    const actualPk = columns.filter((column) => column.pk > 0)
      .sort((a, b) => a.pk - b.pk).map((column) => column.name);
    if (actualPk.join(",") !== spec.primaryKey.join(",")) problems.push({ kind: "primary_key", table });
    // ---- 唯一性键的完整比较语义：PK / UNIQUE / 真正存在的命名唯一索引 ----
    // 列名相同不等于同一条约束：排序规则（NOCASE / RTRIM）、键列顺序、升序 / 降序、表达式键、
    // 部分索引都会改变「哪些写入必须被拒绝」，所以逐项比对，并拒绝任何契约外的唯一索引。
    const actualUnique = uniqueIndexFacts(conn, table);
    const claimed = actualUnique.map(() => false);
    for (const expected of spec.unique) {
      const columns = expected.columns.map((column) => column.name);
      const origin = reportOrigin(expected.origin);
      const exact = actualUnique.findIndex((actual, position) => !claimed[position]
        && uniqueIndexMatches(actual, expected));
      if (exact >= 0) {
        claimed[exact] = true;
        continue;
      }
      const near = actualUnique.findIndex((actual, position) => !claimed[position]
        && sameUniqueColumns(actual, expected));
      if (near >= 0) {
        claimed[near] = true;
        const actual = actualUnique[near];
        problems.push({
          kind: "unique",
          table,
          origin,
          columns,
          reason: "semantics",
          collation: actual.keys.map((key) => key.collation),
          desc: actual.keys.map((key) => key.desc),
          expression: actual.keys.some((key) => key.expression),
        });
      } else {
        problems.push({ kind: "unique", table, origin, columns, reason: "missing" });
      }
    }
    const unexpectedUnique = actualUnique.filter((_, position) => !claimed[position]);
    if (unexpectedUnique.length) {
      problems.push({
        kind: "unexpected_unique_index",
        table,
        indexes: unexpectedUnique.slice(0, MAX_DETAIL_ITEMS).map((actual) => ({
          origin: actual.origin,
          partial: actual.partial,
          columns: keyColumnNames(actual.keys).slice(0, MAX_DETAIL_ITEMS),
        })),
      });
    }
    // `INTEGER PRIMARY KEY` 不另建主键索引：按**真实 rowid 语义**核对（不是只看列名）。
    if (spec.rowidAlias === true) {
      const pkIndexes = actualUnique.filter((actual) => actual.origin === "pk");
      const column = spec.primaryKey[0];
      if (pkIndexes.length || !rowidAliasMatches(conn, table, column)) {
        problems.push({ kind: "rowid_alias", table, column });
      }
    }
    // 外键：目标列组 + 动作（ON DELETE / ON UPDATE / MATCH）整体比对。
    // 实际外键分组与期望外键**一对一**匹配：不能按目标键建 Map（会把重复分组覆盖成一条），
    // 因此同一列组指向同一目标却声明了两次时，每个实际分组都要验动作，并显式拒绝重复；
    // 未声明的额外分组同样拒绝。
    const actualForeignKeys = foreignKeyGroups(conn, table);
    const unmatched = actualForeignKeys.map((fk) => ({ fk, used: false }));
    for (const wanted of spec.foreignKeys) {
      const targetKey = foreignKeyTargetKey(wanted);
      const candidates = unmatched.filter((entry) => !entry.used && foreignKeyTargetKey(entry.fk) === targetKey);
      if (!candidates.length) {
        problems.push({ kind: "foreign_key", table, columns: wanted.from, references: wanted.table });
        continue;
      }
      const want = foreignKeyActions(wanted);
      for (const entry of candidates) {
        entry.used = true;
        const actual = entry.fk;
        if (actual.onDelete !== want.onDelete
          || actual.onUpdate !== want.onUpdate
          || actual.match !== want.match) {
          problems.push({
            kind: "foreign_key_actions",
            table,
            columns: wanted.from,
            references: wanted.table,
            expected: `${want.onDelete}/${want.onUpdate}/${want.match}`,
            actual: `${actual.onDelete}/${actual.onUpdate}/${actual.match}`,
          });
        }
      }
      if (candidates.length > 1) {
        problems.push({
          kind: "foreign_key_duplicate",
          table,
          columns: wanted.from,
          references: wanted.table,
          count: candidates.length,
        });
      }
    }
    const unexpectedForeignKeys = unmatched.filter((entry) => !entry.used).map((entry) => entry.fk);
    if (unexpectedForeignKeys.length) {
      problems.push({
        kind: "unexpected_foreign_keys",
        table,
        columns: unexpectedForeignKeys.map((fk) => fk.from.join(",")).slice(0, MAX_DETAIL_ITEMS),
        references: [...new Set(unexpectedForeignKeys.map((fk) => fk.table))].slice(0, MAX_DETAIL_ITEMS),
      });
    }
  }
  return problems;
}

/** 迁移记录必须是从 1 到当前版本连续的整数，且时间可解析（伪造 / 跳跃 / 缺失都拒绝）。 */
function migrationRecordProblems(conn, version) {
  const rows = conn.prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version").all();
  const problems = [];
  const versions = rows.map((row) => Number(row.version));
  if (!versions.length) {
    problems.push({ kind: "migrations_empty" });
    return { problems, versions };
  }
  for (let index = 0; index < versions.length; index += 1) {
    if (versions[index] !== index + 1) {
      problems.push({ kind: "migrations_gap", versions: versions.slice(0, MAX_DETAIL_ITEMS) });
      break;
    }
  }
  if (versions[versions.length - 1] !== version) problems.push({ kind: "migrations_version_conflict", version });
  const badTimestamp = rows.filter((row) => typeof row.applied_at !== "string"
    || !row.applied_at || Number.isNaN(Date.parse(row.applied_at))).length;
  if (badTimestamp) problems.push({ kind: "migrations_timestamp", count: badTimestamp });
  return { problems, versions };
}

/** 迁移前备份记录：真实库每次真正升级都会登记；缺失 / 形状不合法说明库被改过。 */
function backupRecordProblems(conn, version) {
  const rows = conn.prepare("SELECT version, path, created_at, bytes, integrity FROM schema_backups").all();
  if (!rows.length) return [{ kind: "backup_records_empty" }];
  const problems = [];
  const badVersion = rows.filter((row) => {
    const value = Number(row.version);
    return !Number.isInteger(value) || value < 1 || value > version;
  }).length;
  if (badVersion) problems.push({ kind: "backup_records_version", count: badVersion });
  const badPath = rows.filter((row) => typeof row.path !== "string" || !row.path).length;
  if (badPath) problems.push({ kind: "backup_records_path", count: badPath });
  const badTimestamp = rows.filter((row) => typeof row.created_at !== "string"
    || !row.created_at || Number.isNaN(Date.parse(row.created_at))).length;
  if (badTimestamp) problems.push({ kind: "backup_records_timestamp", count: badTimestamp });
  const badIntegrity = rows.filter((row) => typeof row.integrity !== "string" || !row.integrity).length;
  if (badIntegrity) problems.push({ kind: "backup_records_integrity", count: badIntegrity });
  return problems;
}

/**
 * 只读校验一个库是否为本产品**已独立声明契约的版本**（v3 / v4 / v5）的真实结构。
 * 顺序：必需表 → 版本（未来 / 旧版 / 未支持）→ 该版本自己的列 / 约束 / 默认值 → 迁移与备份记录。
 * **版本号只用于选契约**，不足以为凭：写成 4 但结构还是 v3 会被 `missing_columns` 拦住。
 * `notProductCode` 供调用方按入口语义命名（源库 / 快照）。
 */
function inspectStructure(conn, { notProductCode }) {
  const tables = tableNames(conn);
  const missingTables = REQUIRED_TABLES.filter((table) => !tables.includes(table)).sort();
  if (missingTables.length) {
    throw expected(notProductCode, { missingTables: missingTables.slice(0, MAX_DETAIL_ITEMS) });
  }
  const version = Number(schemaVersion(conn));
  if (!Number.isInteger(version) || version < 0) throw expected("schema_unreadable");
  const supported = SUPPORTED_SCHEMA_VERSIONS;
  if (version > supported[supported.length - 1]) {
    throw expected("schema_unsupported", { found: version, supported: supported[supported.length - 1] });
  }
  if (version < supported[0]) {
    throw expected("schema_outdated", { found: version, supported: supported[0] });
  }
  const structure = STRUCTURES_BY_VERSION[version];
  if (!structure) {
    // 版本在区间内却没有结构契约（例如以后调整了支持集合却没补契约）：明确拒绝，不猜结构。
    throw expected("schema_unsupported", { found: version, supported: supported[supported.length - 1] });
  }
  // 可选组件：任何 `bank_*` 表出现就按已登记 v1 契约完整校验；旧的无组件库不受影响。
  const component = inspectComponent(conn, tables);
  const auxiliary = inspectAuxiliarySchema(conn, version);
  const memory = inspectBusinessMemorySchema(conn, version);
  const reportTrace=inspectReportTraceSchema(conn,version);
  const audit=inspectAuditSchema(conn);
  const batch=inspectBatchSchema(conn);
  const control=inspectRestoreControl(conn);
  const effectiveStructure = component.present
    ? { ...structure, ...COMPONENT_REGISTRY.bank.structure.tables }
    : structure;
  const migrations = migrationRecordProblems(conn, version);
  const problems = [
    ...structureProblems(conn, tables.filter(table => (!auxiliary.present || !AUX_TABLES.includes(table)) && !memory.present.includes(table) && !audit.present.includes(table) && !batch.present.includes(table) && !control.present.includes(table) && !reportTrace.present.includes(table)), effectiveStructure),
    ...auxiliary.problems,
    ...memory.problems,
    ...(reportTrace.facts.length&&!reportTrace.ok?[{kind:'report_trace_structure_invalid'}]:[]),
    ...(control.state==='not_installed'||control.ok?[]:[{kind:'restore_control_invalid'}]),
    ...(audit.state==='not_installed'||audit.ok?[]:[{kind:'audit_structure_or_content_invalid'}]),
    ...(batch.state==='not_installed'||batch.ok?[]:[{kind:'batch_structure_or_content_invalid'}]),
    ...component.problems,
    ...migrations.problems,
    ...backupRecordProblems(conn, version),
  ];
  if (problems.length) {
    throw expected("structure_invalid", {
      schemaVersion: version,
      components: component.present ? [component.name] : [],
      problems: problems.slice(0, MAX_DETAIL_ITEMS),
    });
  }
  return { version, tables, migrations: migrations.versions, component, auxiliary, memory, audit, batch, control, reportTrace };
}

/**
 * 用固定 PRAGMA / SELECT 采集一个 SQLite 库的事实（不改写、不迁移候选库）。
 * 顺序：完整性 → 外键 → 真实结构 / 迁移记录 → 快照物理属性与内容摘要。
 */
function inspectDatabase(conn, { notProductCode = "not_product_database" } = {}) {
  const integrity = integrityState(conn);
  if (!integrity.ok) throw expected("integrity_failed", integrity);
  const foreignKeys = foreignKeyState(conn);
  if (!foreignKeys.ok) throw expected("foreign_key_violation", { rows: foreignKeys.count, tables: foreignKeys.tables });

  const structure = inspectStructure(conn, { notProductCode });
  const journalMode = String(pragmaRows(conn, "PRAGMA journal_mode")[0] ?? "unknown").toLowerCase();
  const pageSize = Number(pragmaRows(conn, "PRAGMA page_size")[0] ?? 0);
  const userVersion = Number(pragmaRows(conn, "PRAGMA user_version")[0] ?? 0);
  const sqliteVersion = String(conn.prepare("SELECT sqlite_version() AS v").get().v ?? "unknown");
  const content = describeContent(conn, structure.tables);
  const components = [];
  if (structure.component && structure.component.present) {
    const contract = COMPONENT_REGISTRY.bank;
    components.push({
      name: contract.name,
      version: structure.component.version,
      tables: [...structure.component.tables].sort(),
      structureDigest: componentStructureDigest(conn, contract, structure.component),
      contentDigest: componentContentDigest(structure.component, content),
      rows: structure.component.tables.reduce((sum, table) => sum + content.tables[table].rows, 0),
    });
  }
  if (structure.auxiliary.present) {
    const auxiliary = structure.auxiliary;
    components.push({ name: 'auxiliary', version: auxiliary.version, tables: [...AUX_TABLES],
      structureDigest: sha256Text(JSON.stringify(auxiliary.objects)),
      contentDigest: componentContentDigest(auxiliary, content),
      rows: AUX_TABLES.reduce((sum, table) => sum + content.tables[table].rows, 0) });
  }
  if (structure.memory.ok) {
    const tables=BUSINESS_MEMORY_TABLES;
    components.push({name:BUSINESS_MEMORY_COMPONENT,version:1,tables:[...tables],
      structureDigest:sha256Text(JSON.stringify(businessMemorySchemaFacts(conn))),
      contentDigest:componentContentDigest({tables},content),rows:tables.reduce((sum,t)=>sum+content.tables[t].rows,0)});
  }
  if (structure.reportTrace.ok) {
    const {tables}=REPORT_TRACE_CONTRACT;
    components.push({name:REPORT_TRACE_COMPONENT,version:1,tables:[...tables],
      structureDigest:sha256Text(JSON.stringify(structure.reportTrace.facts)),
      contentDigest:componentContentDigest({tables},content),rows:tables.reduce((n,t)=>n+content.tables[t].rows,0)});
  }
  if (structure.audit.ok) {
    const audit=structure.audit, tables=auditComponentContract(audit.version).tables;
    components.push({name:AUDIT_COMPONENT,version:audit.version,tables,
      structureDigest:sha256Text(JSON.stringify(auditSchemaFacts(conn,audit.version))),
      contentDigest:componentContentDigest({tables},content),
      rows:tables.reduce((sum,t)=>sum+content.tables[t].rows,0)});
  }
  if(structure.batch.ok) {
    const batch=structure.batch,tables=batchComponentContract(batch.version).tables;
    components.push({name:LOCAL_BATCH_COMPONENT,version:batch.version,tables,
      structureDigest:sha256Text(JSON.stringify(batchSchemaFacts(conn,batch.version))),
      contentDigest:componentContentDigest({tables},content),
      rows:tables.reduce((sum,t)=>sum+content.tables[t].rows,0)});
  }
  if(structure.control.ok){const tables=RESTORE_CONTROL_TABLES;components.push({name:'restore-control',version:1,tables:[...tables],structureDigest:restoreHash(restoreControlFacts(conn)),contentDigest:componentContentDigest({tables},content),rows:tables.reduce((n,t)=>n+content.tables[t].rows,0)});}
  return {
    structure: {
      schemaVersion: structure.version,
      userVersion,
      sqliteVersion,
      migrations: structure.migrations,
      tables: structure.tables,
    },
    components,
    content,
    snapshot: { journalMode, pageSize },
  };
}

function inspectSnapshotFile(filePath) {
  const fileDigest = digestFile(filePath);
  const conn = openDatabase(filePath, { readOnly: true });
  try {
    const facts = inspectDatabase(conn);
    return {
      ...facts,
      snapshot: { file: SNAPSHOT_FILE, bytes: fileDigest.bytes, sha256: fileDigest.sha256, ...facts.snapshot },
    };
  } catch (error) {
    const code = sqliteCode(error, {
      busy: "snapshot_busy",
      unreadable: "snapshot_unreadable",
      readonly: "snapshot_unreadable",
    });
    if (code) throw expected(code);
    throw error;
  } finally {
    try { conn.close(); } catch { /* 只读连接关闭失败不影响结论 */ }
  }
}

// ------------------------------------------------------------------ 清单校验
const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === "string" && value.length > 0;
const isPositiveInteger = (value) => Number.isInteger(value) && value >= 1;
const isNonNegativeInteger = (value) => Number.isInteger(value) && value >= 0;
const isJournalMode = (value) => typeof value === "string" && JOURNAL_MODES.includes(value.toLowerCase());
const isPageSize = (value) => Number.isInteger(value) && value >= 512 && value <= 65536
  && (value & (value - 1)) === 0;
const sortedUnique = (list) => [...new Set(list)].sort();

/**
 * 清单自报 schema 版本的范围判定：更旧 → `schema_outdated`，更新（未来版本）→
 * `schema_unsupported`，在支持集合内且确有独立契约 → `null`。
 */
function supportedVersionRange(version) {
  const versions = SUPPORTED_SCHEMA_VERSIONS;
  const newest = versions[versions.length - 1];
  const oldest = versions[0];
  if (version > newest) return { code: "schema_unsupported", details: { found: version, supported: newest } };
  if (version < oldest) return { code: "schema_outdated", details: { found: version, supported: oldest } };
  if (!Object.prototype.hasOwnProperty.call(STRUCTURES_BY_VERSION, version)) {
    return { code: "schema_unsupported", details: { found: version, supported: newest } };
  }
  return null;
}

/**
 * 校验清单**自身**的字段类型与规范范围（不看快照；与快照的比对在 verifyBackup 里）。
 * 应用版本只校验「存在且是非空字符串」，**不参与兼容判定**（与文档口径一致）：
 * 格式 / 结构版本才是兼容契约。
 */
function validateManifest(manifest) {
  if (!isPlainObject(manifest)) return { code: "manifest_invalid", details: { field: "root" } };
  if (manifest.product !== PRODUCT_ID) return { code: "backup_app_unsupported", details: null };
  if (manifest.format !== BACKUP_FORMAT) return { code: "backup_format_unsupported", details: null };
  if (!Number.isInteger(manifest.formatVersion) || manifest.formatVersion < 1) {
    return { code: "manifest_invalid", details: { field: "formatVersion" } };
  }
  if (manifest.formatVersion > BACKUP_FORMAT_VERSION) {
    return { code: "backup_format_unsupported", details: { supported: BACKUP_FORMAT_VERSION } };
  }
  // 应用版本：只作为生成者记录，缺失 / 类型不合法仍拒绝（不伪装成兼容判定）。
  if (!isNonEmptyString(manifest.appVersion)) return { code: "manifest_invalid", details: { field: "appVersion" } };
  if (typeof manifest.createdAt !== "string" || Number.isNaN(Date.parse(manifest.createdAt))) {
    return { code: "manifest_invalid", details: { field: "createdAt" } };
  }

  const snapshot = manifest.snapshot;
  if (!isPlainObject(snapshot)) return { code: "manifest_invalid", details: { field: "snapshot" } };
  if (snapshot.file !== SNAPSHOT_FILE) return { code: "manifest_invalid", details: { field: "snapshot.file" } };
  if (!isPositiveInteger(snapshot.bytes)) return { code: "manifest_invalid", details: { field: "snapshot.bytes" } };
  if (!isSha256(snapshot.sha256)) return { code: "manifest_invalid", details: { field: "snapshot.sha256" } };
  if (!isPageSize(snapshot.pageSize)) return { code: "manifest_invalid", details: { field: "snapshot.pageSize" } };
  if (!isJournalMode(snapshot.journalMode)) {
    return { code: "manifest_invalid", details: { field: "snapshot.journalMode" } };
  }

  const structure = manifest.structure;
  if (!isPlainObject(structure)) return { code: "manifest_invalid", details: { field: "structure" } };
  if (!isNonNegativeInteger(structure.schemaVersion)) {
    return { code: "manifest_invalid", details: { field: "structure.schemaVersion" } };
  }
  const manifestVersionRange = supportedVersionRange(structure.schemaVersion);
  if (manifestVersionRange) return manifestVersionRange;
  if (!isNonNegativeInteger(structure.userVersion)) {
    return { code: "manifest_invalid", details: { field: "structure.userVersion" } };
  }
  if (!isNonEmptyString(structure.sqliteVersion)) {
    return { code: "manifest_invalid", details: { field: "structure.sqliteVersion" } };
  }
  if (!Array.isArray(structure.tables) || structure.tables.some((name) => !isNonEmptyString(name))) {
    return { code: "manifest_invalid", details: { field: "structure.tables" } };
  }
  if (sortedUnique(structure.tables).length !== structure.tables.length) {
    return { code: "manifest_invalid", details: { field: "structure.tables" } };
  }
  const expectedMigrations = Array.from({ length: structure.schemaVersion }, (_, index) => index + 1);
  if (!Array.isArray(structure.migrations)
    || structure.migrations.some((value) => !Number.isInteger(value))
    || structure.migrations.join(",") !== expectedMigrations.join(",")) {
    return { code: "manifest_invalid", details: { field: "structure.migrations" } };
  }

  const content = manifest.content;
  if (!isPlainObject(content)) return { code: "manifest_invalid", details: { field: "content" } };
  if (!isSha256(content.digest)) return { code: "manifest_invalid", details: { field: "content.digest" } };
  if (!isPlainObject(content.tables)) return { code: "manifest_invalid", details: { field: "content.tables" } };
  const contentTables = Object.keys(content.tables);
  if (contentTables.length !== structure.tables.length
    || sortedUnique(contentTables).join("\u0000") !== sortedUnique(structure.tables).join("\u0000")) {
    return { code: "manifest_invalid", details: { field: "content.tables" } };
  }
  for (const [name, facts] of Object.entries(content.tables)) {
    if (!isNonEmptyString(name) || !isPlainObject(facts)) {
      return { code: "manifest_invalid", details: { field: "content.tables" } };
    }
    if (!isNonNegativeInteger(facts.rows)) return { code: "manifest_invalid", details: { field: "content.tables.rows" } };
    if (!isSha256(facts.digest)) return { code: "manifest_invalid", details: { field: "content.tables.digest" } };
  }

  // 可选组件清单：只有已登记的名字 / 版本 / 表集才能声明；不存在的组件一律拒绝。
  if (manifest.components !== undefined) {
    if (!Array.isArray(manifest.components)) return { code: "manifest_invalid", details: { field: "components" } };
    const seen = new Set();
    for (const entry of manifest.components) {
      if (!isPlainObject(entry)) return { code: "manifest_invalid", details: { field: "components" } };
      if (!isNonEmptyString(entry.name)) return { code: "manifest_invalid", details: { field: "components.name" } };
      const contract = entry.name===AUDIT_COMPONENT && (entry.version===1||entry.version===2) ? auditComponentContract(entry.version) : entry.name===LOCAL_BATCH_COMPONENT && ([1,2,3].includes(entry.version)) ? batchComponentContract(entry.version) : entry.name==='auxiliary'&&[1,2].includes(entry.version)?auxiliaryComponentContract(entry.version):COMPONENT_REGISTRY[entry.name];
      if (!contract) return { code: "component_unsupported", details: { component: entry.name } };
      if (seen.has(entry.name)) return { code: "manifest_invalid", details: { field: "components.name" } };
      seen.add(entry.name);
      if (!Number.isInteger(entry.version) || entry.version < 1) {
        return { code: "manifest_invalid", details: { field: "components.version" } };
      }
      if (entry.version > contract.version) {
        return { code: "component_version_unsupported", details: { component: entry.name, found: entry.version, supported: contract.version } };
      }
      if (entry.version !== contract.version) {
        return { code: "component_version_unsupported", details: { component: entry.name, found: entry.version, supported: contract.version } };
      }
      if (!Array.isArray(entry.tables) || !entry.tables.length
        || entry.tables.some((name) => !isNonEmptyString(name))) {
        return { code: "manifest_invalid", details: { field: "components.tables" } };
      }
      if (sortedUnique(entry.tables).length !== entry.tables.length) {
        return { code: "manifest_invalid", details: { field: "components.tables" } };
      }
      if (entry.tables.join("\u0000") !== contract.tables.join("\u0000")) {
        return { code: "component_tables_mismatch", details: { component: entry.name } };
      }
      if (!isSha256(entry.structureDigest)) {
        return { code: "manifest_invalid", details: { field: "components.structureDigest" } };
      }
      if (!isSha256(entry.contentDigest)) {
        return { code: "manifest_invalid", details: { field: "components.contentDigest" } };
      }
      if (!isNonNegativeInteger(entry.rows)) {
        return { code: "manifest_invalid", details: { field: "components.rows" } };
      }
    }
  }

  const source = manifest.source;
  if (!isPlainObject(source)) return { code: "manifest_invalid", details: { field: "source" } };
  if (!isNonEmptyString(source.file)) return { code: "manifest_invalid", details: { field: "source.file" } };
  if (source.file !== basename(source.file)) return { code: "manifest_invalid", details: { field: "source.file" } };
  if (!isPositiveInteger(source.bytes)) return { code: "manifest_invalid", details: { field: "source.bytes" } };
  if (!isNonNegativeInteger(source.schemaVersion)) {
    return { code: "manifest_invalid", details: { field: "source.schemaVersion" } };
  }
  const sourceVersionRange = supportedVersionRange(source.schemaVersion);
  if (sourceVersionRange) return sourceVersionRange;
  if (source.schemaVersion !== structure.schemaVersion) {
    return { code: "structure_mismatch", details: { field: "source.schemaVersion" } };
  }
  if (!isJournalMode(source.journalMode)) return { code: "manifest_invalid", details: { field: "source.journalMode" } };
  return null;
}

// ------------------------------------------------------------------ 备份
/**
 * 生成备份（快照 + 清单）到一个**全新的**目录。
 * @returns {{ok:boolean,status:string,code:string|null,backupDir?:string,backupMeta?:object,manifest?:object,details?:object}}
 */
export function createBackup({ dbPath, outDir, now = () => new Date() } = {}) {
  const source = examineDatabasePath(dbPath);
  if (source.error) return rejected(source.error);
  const out = prepareNewDirectory(outDir, "out", SNAPSHOT_FILE);
  if (out.error) return rejected(out.error);

  const planned = [join(out.path, SNAPSHOT_FILE), join(out.path, MANIFEST_FILE), join(out.path, BACKUP_INCOMPLETE_MARKER)];
  if (conflictsWithSource(planned, source.path)) return rejected("path_conflicts_source");

  const created = [];
  let reader;
  try {
    // ---- 1) 真正只读打开源库 + 真实结构 / 迁移记录预检（不写源库、不 checkpoint、不删 WAL）----
    reader = openDatabase(source.path, { readOnly: true });
    const pre = inspectStructure(reader, { notProductCode: "not_product_database" });
    const sourceFacts = {
      file: basename(source.path),
      bytes: source.bytes,
      schemaVersion: pre.version,
      journalMode: String(pragmaRows(reader, "PRAGMA journal_mode")[0] ?? "unknown").toLowerCase(),
    };

    // ---- 2) 原子占位（mkdir 独占）+ 未完成标记（fsync 后落盘）----
    try {
      fs.mkdirSync(out.path);
    } catch (error) {
      if (error?.code === "EEXIST") return rejected("out_exists");
      return rejected("out_uncreatable");
    }
    writeSyncedFile(
      join(out.path, BACKUP_INCOMPLETE_MARKER),
      `${JSON.stringify({ startedAt: now().toISOString(), formatVersion: BACKUP_FORMAT_VERSION })}\n`,
      "write_failed",
    );
    created.push(BACKUP_INCOMPLETE_MARKER);

    // ---- 3) 一致性快照：只读连接 + VACUUM INTO（含已提交 WAL，排除未提交事务）----
    const partialName = `${PARTIAL_PREFIX}${process.pid}-${randomTag()}.db`;
    const partialPath = join(out.path, partialName);
    created.push(partialName);
    try {
      reader.prepare("VACUUM INTO ?").run(partialPath);
    } catch (error) {
      throw expected(sqliteCode(error, {
        busy: "source_busy",
        unreadable: "source_not_database",
        readonly: "source_readonly_blocked",
      }) ?? "snapshot_failed");
    }
    if (!fs.existsSync(partialPath)) throw expected("snapshot_failed");
    reader.close();
    reader = undefined;

    // ---- 4) 快照自检 → fsync → 原子 rename（先验证再发布）----
    const facts = inspectSnapshotFile(partialPath);
    syncFile(partialPath, "snapshot_fsync_failed");
    fs.renameSync(partialPath, join(out.path, SNAPSHOT_FILE));
    forgetCreated(created, partialName);
    created.push(SNAPSHOT_FILE);
    syncDirectory(out.path);

    // ---- 5) 清单：写临时文件 → fsync → 原子 rename ----
    const manifest = {
      product: PRODUCT_ID,
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      appVersion: readAppVersion(),
      createdAt: now().toISOString(),
      source: sourceFacts,
      snapshot: {
        file: SNAPSHOT_FILE,
        bytes: facts.snapshot.bytes,
        sha256: facts.snapshot.sha256,
        pageSize: facts.snapshot.pageSize,
        journalMode: facts.snapshot.journalMode,
      },
      structure: facts.structure,
      ...(facts.components.length ? { components: facts.components } : {}),
      content: facts.content,
    };
    const manifestPartial = `${PARTIAL_PREFIX}${process.pid}-${randomTag()}.json`;
    created.push(manifestPartial);
    writeSyncedFile(join(out.path, manifestPartial), `${JSON.stringify(manifest, null, 2)}\n`, "write_failed");
    fs.renameSync(join(out.path, manifestPartial), join(out.path, MANIFEST_FILE));
    forgetCreated(created, manifestPartial);
    created.push(MANIFEST_FILE);
    syncDirectory(out.path);

    // 完成标记最后移除：中断时残留标记会让后续 verify 明确拒绝。
    fs.rmSync(join(out.path, BACKUP_INCOMPLETE_MARKER), { force: true });
    forgetCreated(created, BACKUP_INCOMPLETE_MARKER);
    const finalDirState = syncDirectory(out.path);

    return okResult({
      backupDir: out.path,
      backupMeta: {
        formatVersion: manifest.formatVersion,
        appVersion: manifest.appVersion,
        createdAt: manifest.createdAt,
        schemaVersion: manifest.structure.schemaVersion,
        migrations: manifest.structure.migrations,
        tables: manifest.structure.tables.length,
        rows: Object.values(manifest.content.tables).reduce((sum, entry) => sum + entry.rows, 0),
        components: (manifest.components ?? []).map((entry) => ({
          name: entry.name, version: entry.version, tables: entry.tables.length, rows: entry.rows,
        })),
        snapshotBytes: manifest.snapshot.bytes,
        snapshotSha256: manifest.snapshot.sha256,
        durability: durabilityReport(finalDirState),
      },
      manifest,
    });
  } catch (error) {
    const cleanup = created.length || fs.existsSync(out.path)
      ? removeCreated(out.path, created, { removeDirectory: true })
      : { directoryRemoved: true };
    const failure = asSourceFailure(error);
    // 源库结构问题统一用入口语义的 code 返回。
    let result = failure;
    if (failure.code === "not_product_database") result = rejected("source_not_product_database", failure.details);
    else if (failure.code === "structure_invalid") result = rejected("source_structure_invalid", failure.details);
    if (result.status === "rejected" && !cleanup.directoryRemoved) {
      result.details = { ...(result.details ?? {}), cleanup: "directory_kept" };
    }
    return result;
  } finally {
    if (reader) { try { reader.close(); } catch { /* 只读连接关闭失败不影响结论 */ } }
  }
}

// ------------------------------------------------------------------ 验证
function readManifest(backupDir) {
  const manifestPath = join(backupDir, MANIFEST_FILE);
  const stat = lstatOrNull(manifestPath);
  if (!stat) return { error: rejected("manifest_missing") };
  if (stat.isSymbolicLink()) return { error: rejected("manifest_invalid", { field: "manifest.link" }) };
  if (!stat.isFile()) return { error: rejected("manifest_missing") };
  if (stat.size > MAX_MANIFEST_BYTES) return { error: rejected("manifest_invalid", { field: "manifest.size" }) };
  let parsed,raw;
  try {
    raw=fs.readFileSync(manifestPath,"utf8"); parsed = JSON.parse(raw);
  } catch {
    return { error: rejected("manifest_invalid", { field: "manifest.json" }) };
  }
  const invalid = validateManifest(parsed);
  if (invalid) return { error: rejected(invalid.code, invalid.details) };
  return { manifest: parsed, manifestFileSha256:sha256Text(raw) };
}

function incompleteArtifacts(backupDir) {
  let names;
  try { names = fs.readdirSync(backupDir); } catch { return { error: rejected("backup_dir_missing") }; }
  // 未完成标记 / 临时文件：生成中或中断的备份，一律不当作可用备份。
  const leftovers = names.filter((name) =>
    name === BACKUP_INCOMPLETE_MARKER
    || name === RESTORE_INCOMPLETE_MARKER
    || name.startsWith(PARTIAL_PREFIX));
  // 备份目录内若出现快照的 -wal / -shm / -journal，说明快照依赖附属文件，不是单文件一致快照。
  const sidecars = names.filter((name) => SIDECAR_SUFFIXES.some((suffix) => name === `${SNAPSHOT_FILE}${suffix}`));
  return { leftovers: sortedUnique(leftovers), sidecars: sortedUnique(sidecars), names };
}

/** 清单组件绑定与快照重算事实逐项比对；名称 / 版本 / 表集 / 结构摘要 / 内容摘要 / 行数都要一致。 */
function componentBindingProblems(manifestComponents, actualComponents) {
  const recorded = manifestComponents ?? [];
  if (recorded.length !== actualComponents.length) {
    return {
      code: "component_mismatch",
      details: {
        field: "components",
        recorded: recorded.map((entry) => entry.name),
        actual: actualComponents.map((entry) => entry.name),
      },
    };
  }
  for (const actual of actualComponents) {
    const entry = recorded.find((candidate) => candidate.name === actual.name);
    if (!entry) return { code: "component_mismatch", details: { field: "components", component: actual.name } };
    if (entry.version !== actual.version) {
      return { code: "component_mismatch", details: { component: actual.name, field: "version" } };
    }
    if (entry.tables.join("\u0000") !== actual.tables.join("\u0000")) {
      return { code: "component_mismatch", details: { component: actual.name, field: "tables" } };
    }
    if (entry.structureDigest !== actual.structureDigest) {
      return { code: "component_mismatch", details: { component: actual.name, field: "structureDigest" } };
    }
    if (entry.contentDigest !== actual.contentDigest) {
      return { code: "component_mismatch", details: { component: actual.name, field: "contentDigest" } };
    }
    if (entry.rows !== actual.rows) {
      return { code: "component_mismatch", details: { component: actual.name, field: "rows" } };
    }
  }
  return null;
}

/**
 * 验证一个备份目录：清单格式 / 应用 / 结构版本、快照单文件性、sha256、SQLite 完整性与外键、
 * 真实结构（列 / 约束 / 迁移记录）、内容摘要，以及页大小 / journal mode / user_version 等
 * **可重算字段**与清单的一致性。
 * @returns {{ok:boolean,status:string,code:string|null,backupDir?:string,manifest?:object,summary?:object,details?:object}}
 */
export function verifyBackup({ backupDir } = {}) {
  if (typeof backupDir !== "string" || !backupDir.trim()) return rejected("backup_dir_required");
  const resolvedDir = resolve(backupDir);
  const dirStat = lstatOrNull(resolvedDir);
  if (!dirStat) return rejected("backup_dir_missing");
  if (!dirStat.isDirectory()) return rejected("backup_dir_missing");

  try {
    const artifacts = incompleteArtifacts(resolvedDir);
    if (artifacts.error) return artifacts.error;
    if (artifacts.leftovers.length || artifacts.sidecars.length) {
      return rejected("backup_incomplete", {
        leftovers: artifacts.leftovers.slice(0, MAX_DETAIL_ITEMS),
        sidecars: artifacts.sidecars.slice(0, MAX_DETAIL_ITEMS),
      });
    }

    const read = readManifest(resolvedDir);
    if (read.error) return read.error;
    const manifest = read.manifest;

    // 只按固定文件名取快照，绝不按清单里的路径取文件（清单不提供路径）。
    const snapshotPath = join(resolvedDir, SNAPSHOT_FILE);
    const snapshotStat = lstatOrNull(snapshotPath);
    if (!snapshotStat) return rejected("snapshot_missing");
    if (snapshotStat.isSymbolicLink()) return rejected("snapshot_symlink");
    if (!snapshotStat.isFile()) return rejected("snapshot_missing");
    const fileDigest = digestFile(snapshotPath);
    if (fileDigest.bytes !== manifest.snapshot.bytes) {
      return rejected("snapshot_size_mismatch", { recorded: manifest.snapshot.bytes, actual: fileDigest.bytes });
    }
    if (fileDigest.sha256 !== manifest.snapshot.sha256) return rejected("snapshot_digest_mismatch");

    let facts;
    try {
      facts = inspectSnapshotFile(snapshotPath);
    } catch (error) {
      const failure = asFailure(error);
      if (failure.code === "not_product_database") return rejected("snapshot_not_product_database", failure.details);
      return failure;
    }

    // ---- 结构绑定：表清单 / 版本 / 迁移记录 / user_version 与真实快照逐项比对 ----
    if (facts.structure.tables.length !== manifest.structure.tables.length
      || sortedUnique(facts.structure.tables).join("\u0000") !== sortedUnique(manifest.structure.tables).join("\u0000")) {
      return rejected("structure_mismatch", { field: "tables" });
    }
    if (facts.structure.schemaVersion !== manifest.structure.schemaVersion
      || facts.structure.schemaVersion !== manifest.source.schemaVersion) {
      return rejected("structure_mismatch", {
        field: "schemaVersion",
        recorded: manifest.structure.schemaVersion,
        actual: facts.structure.schemaVersion,
      });
    }
    if (facts.structure.migrations.join(",") !== manifest.structure.migrations.join(",")) {
      return rejected("structure_mismatch", { field: "migrations" });
    }
    if (facts.structure.userVersion !== manifest.structure.userVersion) {
      return rejected("structure_mismatch", { field: "userVersion" });
    }
    // ---- 可选组件绑定：不信清单自报，按快照重算的版本 / 结构 / 内容摘要比对 ----
    const componentBinding = componentBindingProblems(manifest.components, facts.components ?? []);
    if (componentBinding) return rejected(componentBinding.code, componentBinding.details);
    // ---- 可重算的物理属性：不信清单自报 ----
    if (facts.snapshot.pageSize !== manifest.snapshot.pageSize) {
      return rejected("snapshot_metadata_mismatch", {
        field: "pageSize",
        recorded: manifest.snapshot.pageSize,
        actual: facts.snapshot.pageSize,
      });
    }
    if (facts.snapshot.journalMode !== String(manifest.snapshot.journalMode).toLowerCase()) {
      return rejected("snapshot_metadata_mismatch", {
        field: "journalMode",
        recorded: String(manifest.snapshot.journalMode).toLowerCase(),
        actual: facts.snapshot.journalMode,
      });
    }
    // ---- 内容绑定：总摘要 + 每表行数 / 摘要 ----
    if (facts.content.digest !== manifest.content.digest) return rejected("content_mismatch", { field: "digest" });
    for (const table of facts.structure.tables) {
      const recorded = manifest.content.tables[table];
      const actual = facts.content.tables[table];
      if (!recorded || recorded.rows !== actual.rows || recorded.digest !== actual.digest) {
        return rejected("content_mismatch", { field: "table", table });
      }
    }

    return okResult({
      backupDir: resolvedDir,
      manifest,manifestFileSha256:read.manifestFileSha256,
      summary: {
        formatVersion: manifest.formatVersion,
        appVersion: manifest.appVersion,
        createdAt: manifest.createdAt,
        schemaVersion: manifest.structure.schemaVersion,
        migrations: manifest.structure.migrations,
        tables: manifest.structure.tables.length,
        rows: Object.values(manifest.content.tables).reduce((sum, entry) => sum + entry.rows, 0),
        components: (manifest.components ?? []).map((entry) => ({
          name: entry.name, version: entry.version, tables: entry.tables.length, rows: entry.rows,
        })),
        snapshotBytes: manifest.snapshot.bytes,
        snapshotSha256: manifest.snapshot.sha256,
      },
    });
  } catch (error) {
    return asFailure(error);
  }
}

// ------------------------------------------------------------------ 恢复到全新目标
/**
 * 把已验证的备份恢复到一个**全新目录**（恢复后目录内是 `<target>/workbench.db`）。
 * 已存在的目标（空目录也算）默认拒绝且不写入任何内容；先验证再发布；失败 / 中断不留半套数据。
 */
/** 供上层（CLI / 后续接线）查询当前支持的备份格式与结构契约。 */
export function backupContract() {
  return {
    format: BACKUP_FORMAT,
    formatVersion: BACKUP_FORMAT_VERSION,
    product: PRODUCT_ID,
    supportedSchemaVersion: SUPPORTED_SCHEMA_VERSION,
    supportedSchemaVersions: [...SUPPORTED_SCHEMA_VERSIONS],
    productSchemaVersion: IMPORT_SCHEMA_VERSION,
    snapshotFile: SNAPSHOT_FILE,
    manifestFile: MANIFEST_FILE,
    targetDatabase: TARGET_DATABASE_FILE,
    coreTables: [...CORE_ACCOUNTING_TABLES],
    requiredTables: [...REQUIRED_TABLES],
    components: Object.values(COMPONENT_REGISTRY).map((component) => ({
      name: component.name,
      version: component.version,
      tables: [...component.tables],
      contractDigest: sha256Text(JSON.stringify(component.structure)),
      // 说明：这是**契约定义**摘要，不是某个具体库的结构摘要；具体库的摘要写在清单 components[].structureDigest。
    })),
  };
}

/** 将迁移备份绑定到实际持锁的来源连接，而非仅凭文件名。 */
export function assertBackupSourceConnection(conn, manifest) {
  const facts = inspectDatabase(conn);
  if (facts.content.digest !== manifest.content.digest || facts.structure.schemaVersion !== manifest.structure.schemaVersion
      || JSON.stringify(facts.components) !== JSON.stringify(manifest.components ?? [])) {
    const error = new Error('aux_backup_connection_mismatch'); error.code = 'aux_backup_connection_mismatch'; throw error;
  }
}

/** 只读完整校验已安装可选组件的注册表。 */
export function assertSupportedDatabaseConnection(conn) { inspectDatabase(conn); }

/** 仅在固定官方校验通过后授予资格，目标必须不存在。 */
export function assertInstallableComponentSet(manifest,target) {
 const entries=manifest?.components??[];
 if(!Array.isArray(entries)||entries.some(e=>e.name===target||!COMPONENT_REGISTRY[e.name]))throw expected('component_unsupported');
 const seen=new Set();
 for(const e of entries){if(seen.has(e.name))throw expected('component_unsupported');seen.add(e.name);
  const contract=e.name===AUDIT_COMPONENT?auditComponentContract(e.version):e.name===LOCAL_BATCH_COMPONENT?batchComponentContract(e.version):e.name==='auxiliary'?auxiliaryComponentContract(e.version):COMPONENT_REGISTRY[e.name];
  if(e.version!==contract.version||JSON.stringify(e.tables)!==JSON.stringify(contract.tables))throw expected('component_unsupported');
 }
 if(entries.some(e=>['auxiliary',BUSINESS_MEMORY_COMPONENT,REPORT_TRACE_COMPONENT].includes(e.name))&&manifest.structure?.schemaVersion!==5)throw expected('component_unsupported');
 return true;
}
// 恢复发布和业务数据库属于不同的事务领域。
const restoreCapabilities=new WeakMap();
export function assertPrivateRestoreCapability(db,cap){
 const r=restoreCapabilities.get(cap);
 if(!r||r.db!==db||!db.isTransaction)throw restoreError('restore_contract_required');
 const main=db.prepare('PRAGMA database_list').all().find(row=>row.name==='main')?.file;
 if(typeof main!=='string'||restorePathKey(main)!==restorePathKey(r.file))throw restoreError('restore_target_binding_mismatch');
 const id=plainRestorePath(main),s=assertRestoreControl(db).row;
 if(id.dev!==r.identity.dev||id.ino!==r.identity.ino||s.target_instance_id!==r.targetInstanceId||s.restore_operation_id!==r.operationId||s.ledger_binding_digest!==r.ledgerBindingDigest||s.source_backup_digest!==r.backupDigest||s.target_binding_digest!==r.targetBindingDigest)throw restoreError('restore_target_binding_mismatch');
}
const identitySame=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const pathDigest=path=>restoreHash(restorePathKey(path));
const ledgerBinding=(db,path)=>{const id=plainRestorePath(path);return restoreHash(['restore-ledger-binding-v1',restoreLedgerId(db),pathDigest(path),id.dev,id.ino]);};
const targetBinding=(binding,op,path,id)=>restoreHash(['restore-target-binding-v1',binding,op,pathDigest(path),id]);
function restoreArgs({backupDir,targetDir,ledgerPath,operationId}){
 if(![backupDir,targetDir,ledgerPath].every(v=>typeof v==='string'&&v.length)||!restoreTechId(operationId))throw restoreError('restore_contract_required');
 plainRestorePath(backupDir,{directory:true});plainRestorePath(join(backupDir,SNAPSHOT_FILE));plainRestorePath(join(backupDir,MANIFEST_FILE));
 plainRestorePath(dirname(targetDir),{directory:true});plainRestorePath(dirname(ledgerPath),{directory:true});
 // 即使对象尚未创建，也必须提供显式、规范化的绝对路径。
 if(resolve(targetDir)!==targetDir||resolve(ledgerPath)!==ledgerPath)throw restoreError('restore_target_binding_mismatch');
 const roots=[backupDir,targetDir,dirname(ledgerPath)];
 for(let i=0;i<roots.length;i++)for(let j=i+1;j<roots.length;j++)if(isInside(roots[i],roots[j])||isInside(roots[j],roots[i]))throw restoreError('restore_target_binding_mismatch');
 for(const file of [ledgerPath,...sidecarsOf(ledgerPath)])if(fs.existsSync(file))plainRestorePath(file);
}
function restoreFailure(e,{published=false}={}){
 const code=typeof e?.code==='string'&&(/^(restore_|target_|snapshot_|structure_|component_)/.test(e.code))?e.code:'restore_verify_failed';
 return {ok:false,status:published?'unknown':'rejected',code:published?'restore_published_pending':code,details:null};
}
function controlSnapshot(db){const c=inspectRestoreControl(db);return {controlTargetInstanceId:c.ok?c.row.target_instance_id:null,auditInstanceId:inspectAuditSchema(db).activeInstanceId??null,batchInstanceId:[2,3].includes(inspectBatchSchema(db).version)?db.prepare('SELECT instance_id FROM local_batch_database_instances WHERE is_active=1').get()?.instance_id??null:null};}
function convertPrivateCopy(file,ctx){
 const db=new DatabaseSync(file);const cap=Object.freeze(Object.create(null));let source;
 try {
  db.exec('PRAGMA foreign_keys=ON');const facts=inspectDatabase(db);source=controlSnapshot(db);
  db.exec('BEGIN IMMEDIATE');
  const old=inspectRestoreControl(db);
  if(old.state==='not_installed')for(const sql of RESTORE_CONTROL_SQL)db.exec(sql);
  else {if(!old.ok)throw restoreError('restore_control_invalid');db.exec('DELETE FROM restore_control_state; DELETE FROM restore_control_component');}
  db.prepare('INSERT INTO restore_control_component VALUES(?,?,?)').run('restore-control',1,ctx.at);
  db.prepare("INSERT INTO restore_control_state VALUES(1,?,?,?,?,?,'pending',?,NULL)").run(ctx.targetInstanceId,ctx.operationId,ctx.backupDigest,ctx.ledgerBindingDigest,ctx.targetBindingDigest,ctx.at);
  restoreCapabilities.set(cap,{...ctx,db,file,identity:plainRestorePath(file)});
  if(facts.components.some(e=>e.name===AUDIT_COMPONENT))markAuditInstanceFork(db,{capability:cap,createdAt:ctx.at});
  const batch=facts.components.find(e=>e.name===LOCAL_BATCH_COMPONENT);
  if(batch){
   if(batch.version>=2){
    const parent=source.batchInstanceId,id=randomUUID(),audit=inspectAuditSchema(db).activeInstanceId??null;
    db.exec('UPDATE local_batch_database_instances SET is_active=0 WHERE is_active=1');
    db.prepare("INSERT INTO local_batch_database_instances VALUES(?,?,?,1,?,'restore-new','restore_pending',?,?)").run(id,parent,audit,ctx.at,ctx.operationId,ctx.backupDigest);
    db.prepare("INSERT INTO local_batch_job_bindings SELECT ?,id,'disabled',NULL,? FROM local_batch_jobs").run(id,ctx.at);
    db.prepare("INSERT INTO local_batch_input_bindings SELECT ?,input_key,'disabled',NULL,? FROM local_batch_inputs").run(id,ctx.at);
   }
   if(batch.version===3){
    const locks=db.prepare('SELECT * FROM local_batch_locks').all();
    for(const l of locks){const row=db.prepare('SELECT last_token FROM local_batch_lock_epochs WHERE resource_key=?').get(l.resource_key);if(!row||row.last_token!==l.fencing_token||row.last_token>=Number.MAX_SAFE_INTEGER)throw restoreError('restore_verify_failed');db.prepare('UPDATE local_batch_lock_epochs SET last_token=? WHERE resource_key=?').run(row.last_token+1,l.resource_key);}
   }
   db.exec("DELETE FROM local_batch_locks; UPDATE local_batch_stages SET status='needs_review' WHERE status='running'");
  }
  assertRestoreControl(db);inspectDatabase(db);db.exec('COMMIT');
  if(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase()==='wal')db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
 }catch(e){if(db.isTransaction)try{db.exec('ROLLBACK');}catch{}throw e;}finally{restoreCapabilities.delete(cap);db.close();}
 for(const side of sidecarsOf(file))if(fs.existsSync(side))throw restoreError('restore_verify_failed');
 return source;
}
const exactKeys=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===[...keys].sort().join(',');
function validReceipt(r){
 restoreCanonical(r);
 const top=['product','receiptVersion','operationId','ledgerId','ledgerBindingDigest','targetBindingDigest','targetInstanceId','source','target','createdAt'];
 const src=['snapshot','manifestFileSha256','coreVersion','components','controlTargetInstanceId','auditInstanceId','batchInstanceId'];
 const tgt=['database','coreVersion','components','auditInstanceId','batchInstanceId','writeState'];
 const comp=(a,target)=>Array.isArray(a)&&a.every((x,i)=>exactKeys(x,target?['name','version','structureDigest','contentDigest']:['name','version'])&&typeof x.name==='string'&&Number.isSafeInteger(x.version)&&x.version>0&&(!i||a[i-1].name<x.name)&&(!target||restoreDigest(x.structureDigest)&&restoreDigest(x.contentDigest)));
 if(!exactKeys(r,top)||r.product!==PRODUCT_ID||r.receiptVersion!==2||!restoreTechId(r.operationId)||![r.ledgerId,r.targetInstanceId].every(isRestoreUuid)||![r.ledgerBindingDigest,r.targetBindingDigest].every(restoreDigest)||!exactKeys(r.source,src)||!exactKeys(r.target,tgt)||!exactKeys(r.source.snapshot,['sha256','bytes'])||!restoreDigest(r.source.snapshot.sha256)||!Number.isSafeInteger(r.source.snapshot.bytes)||r.source.snapshot.bytes<1||!restoreDigest(r.source.manifestFileSha256)||!SUPPORTED_SCHEMA_VERSIONS.includes(r.source.coreVersion)||r.target.coreVersion!==r.source.coreVersion||!comp(r.source.components,false)||!comp(r.target.components,true)||!exactKeys(r.target.database,['file','bytes','sha256','identity'])||r.target.database.file!==TARGET_DATABASE_FILE||!restoreDigest(r.target.database.sha256)||!Number.isSafeInteger(r.target.database.bytes)||r.target.database.bytes<1||!exactKeys(r.target.database.identity,['dev','ino'])||![r.target.database.identity.dev,r.target.database.identity.ino].every(v=>typeof v==='string'&&/^\d+$/.test(v))||r.target.writeState!=='pending'||typeof r.createdAt!=='string'||!Number.isFinite(Date.parse(r.createdAt))||new Date(r.createdAt).toISOString()!==r.createdAt)throw restoreError('restore_receipt_mismatch');
 for(const o of [r.source,r.target])for(const k of ['auditInstanceId','batchInstanceId'])if(o[k]!==null&&!restoreTechId(o[k]))throw restoreError('restore_receipt_mismatch');
 if(r.source.controlTargetInstanceId!==null&&!isRestoreUuid(r.source.controlTargetInstanceId))throw restoreError('restore_receipt_mismatch');
 return r;
}

function verifyRestorePreservation(snapshot,target,receipt){
 const source=new DatabaseSync(snapshot,{readOnly:true});
 const rows=(db,t)=>db.prepare('SELECT * FROM '+quoteIdent(t)+' ORDER BY rowid').all();
 const equal=(a,b)=>JSON.stringify(a.map(canonicalRow))===JSON.stringify(b.map(canonicalRow));
 try {
  const original=inspectDatabase(source),ids=controlSnapshot(source);
  if(ids.controlTargetInstanceId!==receipt.source.controlTargetInstanceId||ids.auditInstanceId!==receipt.source.auditInstanceId||ids.batchInstanceId!==receipt.source.batchInstanceId)throw Error();
  const exceptions=new Set([...RESTORE_CONTROL_TABLES,'audit_database_instances','local_batch_database_instances','local_batch_job_bindings','local_batch_input_bindings','local_batch_locks','local_batch_lock_epochs','local_batch_stages']);
  for(const t of original.structure.tables)if(!exceptions.has(t)&&!equal(rows(source,t),rows(target,t)))throw Error();
  const audit=original.components.find(c=>c.name===AUDIT_COMPONENT);
  if(audit){const old=rows(source,'audit_database_instances').map(r=>({...r,is_active:0})),actual=rows(target,'audit_database_instances');if(!equal(old,actual.filter(r=>r.instance_id!==receipt.target.auditInstanceId))||actual.length!==old.length+1)throw Error();}
  const batch=original.components.find(c=>c.name===LOCAL_BATCH_COMPONENT);
  if(batch){
   if(!equal(rows(source,'local_batch_stages').map(r=>r.status==='running'?{...r,status:'needs_review'}:r),rows(target,'local_batch_stages'))||rows(target,'local_batch_locks').length)throw Error();
   if(batch.version>=2){
    const old=rows(source,'local_batch_database_instances').map(r=>({...r,is_active:0})),actual=rows(target,'local_batch_database_instances');if(!equal(old,actual.filter(r=>r.instance_id!==receipt.target.batchInstanceId))||actual.length!==old.length+1)throw Error();
    for(const t of ['local_batch_job_bindings','local_batch_input_bindings'])if(!equal(rows(source,t),rows(target,t).filter(r=>r.database_instance_id!==receipt.target.batchInstanceId)))throw Error();
    if(rows(target,'local_batch_job_bindings').filter(r=>r.database_instance_id===receipt.target.batchInstanceId).some(r=>r.output_state!=='disabled'||r.output_root!==null)||rows(target,'local_batch_input_bindings').filter(r=>r.database_instance_id===receipt.target.batchInstanceId).some(r=>r.mode!=='disabled'||r.source_path!==null))throw Error();
   }
   if(batch.version===3){const active=new Set(rows(source,'local_batch_locks').map(r=>r.resource_key));if(!equal(rows(source,'local_batch_lock_epochs').map(r=>active.has(r.resource_key)?{...r,last_token:r.last_token+1}:r),rows(target,'local_batch_lock_epochs')))throw Error();}
  }
 }catch{throw restoreError('restore_verify_failed');}finally{source.close();}
}

// 唯一允许有两个硬链接的对象，是本操作精确的发布配对；
// 不进行目录发现，也不提供通用硬链接例外。
function ownedPublicationPair(file,partial,expectedIdentity){
 plainRestorePath(dirname(file),{directory:true});
 const a=fs.lstatSync(file,{bigint:true}),b=fs.lstatSync(partial,{bigint:true});
 if(!a.isFile()||!b.isFile()||a.isSymbolicLink()||b.isSymbolicLink()||a.nlink!==2n||b.nlink!==2n||a.dev!==b.dev||a.ino!==b.ino||String(a.dev)!==expectedIdentity.dev||String(a.ino)!==expectedIdentity.ino||restorePathKey(fs.realpathSync.native(file))!==restorePathKey(file)||restorePathKey(fs.realpathSync.native(partial))!==restorePathKey(partial))throw restoreError('restore_target_binding_mismatch');
 return {dev:String(a.dev),ino:String(a.ino)};
}

function receiptEvidence({backupDir,targetDir,ledgerPath,operationId},db,verified){
 const op=getRestoreOperation(db,operationId);if(!op||op.bindingVersion!==1)throw restoreError('restore_target_binding_mismatch');
 plainRestorePath(targetDir,{directory:true});plainRestorePath(join(targetDir,RESTORE_RECEIPT_FILE));
 const receipt=validReceipt(JSON.parse(fs.readFileSync(join(targetDir,RESTORE_RECEIPT_FILE),'utf8'))),binding=ledgerBinding(db,ledgerPath),manifest=verified.manifest;
 if(receipt.operationId!==operationId||receipt.ledgerId!==restoreLedgerId(db)||receipt.ledgerBindingDigest!==binding||receipt.targetInstanceId!==op.targetInstanceId||receipt.targetBindingDigest!==op.targetBindingDigest||targetBinding(binding,operationId,targetDir,receipt.targetInstanceId)!==op.targetBindingDigest||receipt.source.snapshot.sha256!==op.backupDigest||receipt.source.snapshot.sha256!==manifest.snapshot.sha256||receipt.source.snapshot.bytes!==manifest.snapshot.bytes||receipt.source.manifestFileSha256!==digestFile(join(backupDir,MANIFEST_FILE)).sha256||receipt.source.coreVersion!==manifest.structure.schemaVersion||restoreCanonical(receipt.source.components)!==restoreCanonical((manifest.components??[]).map(({name,version})=>({name,version})).sort((a,b)=>a.name<b.name?-1:1)))throw restoreError('restore_target_binding_mismatch');
 if(op.receipt!==null&&restoreHash(receipt)!==op.receipt)throw restoreError('restore_receipt_mismatch');
 const manifestCopy=join(targetDir,MANIFEST_FILE);plainRestorePath(manifestCopy);if(digestFile(manifestCopy).sha256!==receipt.source.manifestFileSha256)throw restoreError('restore_receipt_mismatch');
 const file=join(targetDir,TARGET_DATABASE_FILE);
 let candidate=file;
 if(!fs.existsSync(file)){
  // 私有文件名绑定操作，不通过扫描其他目录发现。
  candidate=join(targetDir,`${PARTIAL_PREFIX}${receipt.targetInstanceId}.db`);
 }
 const partial=join(targetDir,`${PARTIAL_PREFIX}${receipt.targetInstanceId}.db`);let pair=false,identity;
 try{identity=plainRestorePath(candidate);}catch(error){
  if(candidate!==file||!op.receipt||!['prepared','unknown','succeeded'].includes(op.status)||!fs.existsSync(partial))throw error;
  identity=ownedPublicationPair(file,partial,receipt.target.database.identity);pair=true;
 }
 if(!identitySame(identity,receipt.target.database.identity))throw restoreError('restore_target_binding_mismatch');
 // 释放之后，由仅追加激活锚点及其官方保护点确立连续关系；
 // 已发生的发布摘要永不改变。
 for(const side of sidecarsOf(candidate))if(fs.existsSync(side))plainRestorePath(side);
 const current=new DatabaseSync(candidate,{readOnly:true});
 try{const state=assertRestoreControl(current).row;if(state.write_state==='ready'){
  if(pair||candidate!==file||op.status!=='succeeded'||op.targetDigest!==receipt.target.database.sha256)throw restoreError('restore_verify_failed');
  verifyActivatedTarget(current,{receipt,op,binding,backupDir,targetDir,operationId,verified});
  return {receipt,candidate,file,ownedPublicationPair:null,targetDigest:op.targetDigest,targetInstanceId:op.targetInstanceId,receiptDigest:restoreHash(receipt),backupDigest:op.backupDigest};
 }}finally{current.close();}
 if([...sidecarsOf(candidate),...(pair?sidecarsOf(partial):[])].some(p=>fs.existsSync(p)))throw restoreError('restore_verify_failed');
 const actual=digestFile(candidate);if(actual.sha256!==receipt.target.database.sha256||actual.bytes!==receipt.target.database.bytes)throw restoreError('restore_digest_mismatch');
 const conn=new DatabaseSync(candidate,{readOnly:true});
 try {
  const facts=inspectDatabase(conn),s=assertRestoreControl(conn).row,ids=controlSnapshot(conn);
  verifyRestorePreservation(join(backupDir,SNAPSHOT_FILE),conn,receipt);
  if(s.target_instance_id!==receipt.targetInstanceId||s.restore_operation_id!==operationId||s.source_backup_digest!==op.backupDigest||s.ledger_binding_digest!==binding||s.target_binding_digest!==op.targetBindingDigest||s.write_state!=='pending'||facts.structure.schemaVersion!==receipt.target.coreVersion||ids.auditInstanceId!==receipt.target.auditInstanceId||ids.batchInstanceId!==receipt.target.batchInstanceId||restoreCanonical(facts.components.map(({name,version,structureDigest,contentDigest})=>({name,version,structureDigest,contentDigest})).sort((a,b)=>a.name<b.name?-1:1))!==restoreCanonical(receipt.target.components))throw restoreError('restore_verify_failed');
  // 每个新激活分叉都须精确链接到发布时记录的来源激活身份。
  if(ids.auditInstanceId!==null&&conn.prepare('SELECT parent_instance_id,note_code FROM audit_database_instances WHERE is_active=1').get()?.parent_instance_id!==receipt.source.auditInstanceId)throw restoreError('restore_verify_failed');
  if(ids.batchInstanceId!==null){const active=conn.prepare('SELECT * FROM local_batch_database_instances WHERE is_active=1').get();if(active.parent_instance_id!==receipt.source.batchInstanceId||active.write_state!=='restore_pending'||active.restore_operation_id!==operationId||active.source_backup_digest!==op.backupDigest)throw restoreError('restore_verify_failed');}
 }finally{conn.close();}
 return {receipt,candidate,file,ownedPublicationPair:pair?partial:null,targetDigest:actual.sha256,targetInstanceId:op.targetInstanceId,receiptDigest:restoreHash(receipt),backupDigest:op.backupDigest};
}
function publishEvidence(e,targetDir){
 if(e.ownedPublicationPair){
  // 只有 receiptEvidence 验完全部台账/回执、SHA、严格内容、
  // 来源保全及实例链绑定后，才可移除此已知部分对象。
  ownedPublicationPair(e.file,e.ownedPublicationPair,e.receipt.target.database.identity);
  fs.unlinkSync(e.ownedPublicationPair);
 }
 if(e.candidate!==e.file){
  // link 是独占创建，不会像 rename 那样覆盖既有文件；unlink 只移除链接并保留已验证对象。
  fs.linkSync(e.candidate,e.file);fs.unlinkSync(e.candidate);
 }
 const identity=plainRestorePath(e.file);if(!identitySame(identity,e.receipt.target.database.identity))throw restoreError('restore_target_binding_mismatch');
 const marker=join(targetDir,RESTORE_INCOMPLETE_MARKER);if(fs.existsSync(marker)){plainRestorePath(marker);fs.unlinkSync(marker);}
 const state=syncDirectory(targetDir);if(state.supported&&!state.synced)throw restoreError('restore_fsync_failed');return durabilityReport(state);
}
export function restoreNew(args={}){
 let ledger,published=false,started=false;
 try {
  const {backupDir,targetDir,ledgerPath,operationId,now=()=>new Date()}=args;
  if(![backupDir,targetDir,ledgerPath].every(v=>typeof v==='string'&&v.length)||!restoreTechId(operationId))throw restoreError('restore_contract_required');
  const verified=verifyBackup({backupDir});if(!verified.ok)return {...verified,stage:'verify'};restoreArgs(args);
  const manifest=verified.manifest,sourceManifestBytes=fs.readFileSync(join(backupDir,MANIFEST_FILE));if(sha256Text(sourceManifestBytes)!==verified.manifestFileSha256)throw restoreError("restore_verify_failed");
  ledger=openRestoreLedger(ledgerPath,{create:true});ledger.exec('PRAGMA busy_timeout=5000');
  const binding=ledgerBinding(ledger,ledgerPath),existing=getRestoreOperation(ledger,operationId),id=existing?.targetInstanceId??randomUUID();
  const input={operationId,backupDigest:manifest.snapshot.sha256,backupBytes:manifest.snapshot.bytes,backupSchemaVersion:manifest.structure.schemaVersion,componentVersions:{core:manifest.structure.schemaVersion,...Object.fromEntries((manifest.components??[]).map(c=>[c.name,c.version]))},producer:PRODUCT_ID,targetInstanceId:id,targetBindingDigest:targetBinding(binding,operationId,targetDir,id)};
  let begin;
  try{begin=beginRestoreOperation(ledger,input);}catch(error){
   if(error.code!=='restore_operation_conflict'||existing)throw error;
   const race=getRestoreOperation(ledger,operationId);if(!race)throw error;
   input.targetInstanceId=race.targetInstanceId;input.targetBindingDigest=targetBinding(binding,operationId,targetDir,race.targetInstanceId);begin=beginRestoreOperation(ledger,input);
  }
  if(!begin.created){ledger.close();ledger=null;return reconcileRestore(args);}
  started=true;const planned=prepareNewDirectory(targetDir,'target',TARGET_DATABASE_FILE);if(planned.error)throw expected(planned.error);plainRestorePath(targetDir,{absent:true});fs.mkdirSync(targetDir);plainRestorePath(targetDir,{directory:true});
  const at=now().toISOString(),partial=join(targetDir,`${PARTIAL_PREFIX}${id}.db`);
  writeSyncedFile(join(targetDir,RESTORE_INCOMPLETE_MARKER),restoreCanonical({operationId,targetInstanceId:id,targetBindingDigest:input.targetBindingDigest})+'\n','restore_fsync_failed');
  fs.copyFileSync(join(backupDir,SNAPSHOT_FILE),partial,fs.constants.COPYFILE_EXCL);
  if(digestFile(partial).sha256!==manifest.snapshot.sha256||digestFile(partial).bytes!==manifest.snapshot.bytes)throw restoreError('snapshot_digest_mismatch');
  inspectSnapshotFile(partial);
  const source=convertPrivateCopy(partial,{targetInstanceId:id,operationId,backupDigest:manifest.snapshot.sha256,ledgerBindingDigest:binding,targetBindingDigest:input.targetBindingDigest,at});
  syncFile(partial,'restore_fsync_failed');const converted=inspectSnapshotFile(partial),conn=new DatabaseSync(partial,{readOnly:true});let ids;try{ids=controlSnapshot(conn);}finally{conn.close();}
  const receipt=validReceipt({product:PRODUCT_ID,receiptVersion:2,operationId,ledgerId:restoreLedgerId(ledger),ledgerBindingDigest:binding,targetBindingDigest:input.targetBindingDigest,targetInstanceId:id,source:{snapshot:{sha256:manifest.snapshot.sha256,bytes:manifest.snapshot.bytes},manifestFileSha256:sha256Text(sourceManifestBytes),coreVersion:manifest.structure.schemaVersion,components:(manifest.components??[]).map(({name,version})=>({name,version})).sort((a,b)=>a.name<b.name?-1:1),...source},target:{database:{file:TARGET_DATABASE_FILE,bytes:converted.snapshot.bytes,sha256:converted.snapshot.sha256,identity:((({dev,ino})=>({dev,ino}))(plainRestorePath(partial)))},coreVersion:converted.structure.schemaVersion,components:converted.components.map(({name,version,structureDigest,contentDigest})=>({name,version,structureDigest,contentDigest})).sort((a,b)=>a.name<b.name?-1:1),auditInstanceId:ids.auditInstanceId,batchInstanceId:ids.batchInstanceId,writeState:'pending'},createdAt:at});
  writeSyncedFile(join(targetDir,MANIFEST_FILE),sourceManifestBytes,'restore_fsync_failed');
  writeSyncedFile(join(targetDir,RESTORE_RECEIPT_FILE),restoreCanonical(receipt)+'\n','restore_fsync_failed');
  const dirState=syncDirectory(targetDir);if(dirState.supported&&!dirState.synced)throw restoreError('restore_fsync_failed');
  markRestorePrepared(ledger,{operationId,receipt:restoreHash(receipt)});
  const evidence=receiptEvidence(args,ledger,verified),durability=publishEvidence(evidence,targetDir);published=true;
  completeRestoreOperation(ledger,{operationId,receipt:evidence.receiptDigest,backupDigest:evidence.backupDigest,targetDigest:evidence.targetDigest,targetInstanceId:id});
  return okResult({targetDir,database:TARGET_DATABASE_FILE,receipt,durability,sourcePathVerified:false,summary:{schemaVersion:receipt.target.coreVersion,snapshotBytes:manifest.snapshot.bytes,snapshotSha256:manifest.snapshot.sha256,targetSha256:evidence.targetDigest,components:receipt.target.components}});
 }catch(error){
  if(started&&ledger){
   const targetFile=join(args.targetDir,TARGET_DATABASE_FILE);published=published||fs.existsSync(targetFile);
   try{failRestoreOperation(ledger,{operationId:args.operationId,status:published?'unknown':'failed',resultCode:published?'restore_published_pending':'restore_new_failed',reasonCode:'restore_verify_failed'});}catch{}
  }
  return restoreFailure(error,{published});
 }finally{ledger?.close();}
}
export function reconcileRestore(args={}){
 let ledger,published=false;
 try {
  restoreArgs(args);const verified=verifyBackup({backupDir:args.backupDir});if(!verified.ok)return {...verified,stage:'verify'};
  ledger=openRestoreLedger(args.ledgerPath);ledger.exec('PRAGMA busy_timeout=5000');
  const op=getRestoreOperation(ledger,args.operationId);if(!op||op.bindingVersion!==1)throw restoreError('restore_target_binding_mismatch');
  if(targetBinding(ledgerBinding(ledger,args.ledgerPath),args.operationId,args.targetDir,op.targetInstanceId)!==op.targetBindingDigest||op.backupDigest!==verified.manifest.snapshot.sha256)throw restoreError('restore_operation_conflict');
  const e=receiptEvidence(args,ledger,verified);
  if(['failed','rejected'].includes(op.status))return {ok:false,status:op.status,code:'restore_reconcile_pending',details:null};
  if(op.status==='started')markRestorePrepared(ledger,{operationId:args.operationId,receipt:e.receiptDigest});
  const durability=publishEvidence(e,args.targetDir);published=true;
  const done=reconcileRestoreOperation(ledger,{operationId:args.operationId,verifyPublished:()=>({targetDigest:e.targetDigest,targetInstanceId:e.targetInstanceId,receipt:e.receiptDigest,backupDigest:e.backupDigest})});
  return okResult({targetDir:args.targetDir,database:TARGET_DATABASE_FILE,receipt:e.receipt,durability,terminal:done.terminal,reconciled:done.reconciled});
 }catch(e){if(published)return restoreFailure(e,{published:true});return {ok:false,status:'unknown',code:e?.code==='restore_operation_conflict'?e.code:'restore_reconcile_pending',details:null};}finally{ledger?.close();}
}

function activationContract(args,{activate=false}={}) {
 restoreCanonical(args);
 const allowed=['backupDir','targetDir','ledgerPath','operationId',...(activate?['plan','outDir']:['plan'])];
 if(Object.keys(args).some(k=>!allowed.includes(k))||activate&&(!args.plan||typeof args.outDir!=='string'))throw restoreError('restore_contract_required');
 restoreArgs(args);plainRestorePath(args.targetDir,{directory:true});
 if(fs.existsSync(join(args.targetDir,RESTORE_INCOMPLETE_MARKER))||fs.readdirSync(args.targetDir).some(n=>n.startsWith(PARTIAL_PREFIX)))throw restoreError('restore_target_pending');
 if(activate){
  const roots=[args.backupDir,args.targetDir,dirname(args.ledgerPath),args.outDir];
  if(resolve(args.outDir)!==args.outDir)throw restoreError('restore_target_binding_mismatch');
  for(let i=0;i<roots.length;i++)for(let j=i+1;j<roots.length;j++)if(isInside(roots[i],roots[j])||isInside(roots[j],roots[i]))throw restoreError('restore_target_binding_mismatch');
  // 重复 ready 请求可使用已记录的保护目录。
  if(fs.existsSync(args.outDir))plainRestorePath(args.outDir,{directory:true});else plainRestorePath(args.outDir,{absent:true});
 }
}
const MAINTENANCE_FILE='restore-maintenance.json';
function maintenanceEvidence(args,ledger,verified) {
 const marker=join(args.targetDir,MAINTENANCE_FILE);if(!fs.existsSync(marker))return null;
 plainRestorePath(marker);const m=JSON.parse(fs.readFileSync(marker,'utf8'));restoreCanonical(m);
 if(!exactKeys(m,['version','targetInstanceId','operationId','receiptDigest','publishedDigest','targetIdentity','planDigest','protectionDir','protectionDigest','protectionSnapshotDigest','anchorDigest'])||m.version!==1||m.operationId!==args.operationId||m.protectionDir!==args.outDir||!restoreDigest(m.planDigest)||m.anchorDigest!==null&&!restoreDigest(m.anchorDigest))throw restoreError('restore_maintenance_invalid');
 const receiptFile=join(args.targetDir,RESTORE_RECEIPT_FILE);plainRestorePath(receiptFile);
 const receipt=validReceipt(JSON.parse(fs.readFileSync(receiptFile,'utf8'))),op=getRestoreOperation(ledger,args.operationId),binding=ledgerBinding(ledger,args.ledgerPath);
 if(op?.status!=='succeeded'||receipt.operationId!==args.operationId||restoreHash(receipt)!==op.receipt||receipt.ledgerBindingDigest!==binding||receipt.ledgerId!==restoreLedgerId(ledger)||targetBinding(binding,args.operationId,args.targetDir,receipt.targetInstanceId)!==op.targetBindingDigest||m.targetInstanceId!==op.targetInstanceId||m.targetInstanceId!==receipt.targetInstanceId||m.receiptDigest!==op.receipt||m.publishedDigest!==receipt.target.database.sha256||m.publishedDigest!==op.targetDigest||receipt.source.snapshot.sha256!==verified.manifest.snapshot.sha256||receipt.source.manifestFileSha256!==verified.manifestFileSha256||!exactKeys(m.targetIdentity,['dev','ino'])||!identitySame(m.targetIdentity,receipt.target.database.identity)||!identitySame(m.targetIdentity,plainRestorePath(join(args.targetDir,TARGET_DATABASE_FILE))))throw restoreError('restore_maintenance_invalid');
 const protection=verifyBackup({backupDir:m.protectionDir});
 if(!protection.ok||m.protectionDigest!==protection.manifestFileSha256||m.protectionSnapshotDigest!==protection.manifest.snapshot.sha256)throw restoreError('restore_maintenance_invalid');
 const d=new DatabaseSync(join(m.protectionDir,SNAPSHOT_FILE),{readOnly:true});
 try{
  const s=assertRestoreControl(d).row,f=inspectDatabase(d);
  if(s.write_state!=='pending'||s.target_instance_id!==m.targetInstanceId||s.restore_operation_id!==args.operationId||s.source_backup_digest!==op.backupDigest||s.ledger_binding_digest!==binding||s.target_binding_digest!==op.targetBindingDigest||f.structure.schemaVersion!==receipt.target.coreVersion||restoreCanonical(f.components.map(({name,version,structureDigest,contentDigest})=>({name,version,structureDigest,contentDigest})).sort((a,b)=>a.name<b.name?-1:1))!==restoreCanonical(receipt.target.components))throw restoreError('restore_maintenance_invalid');
  verifyRestorePreservation(join(args.backupDir,SNAPSHOT_FILE),d,receipt);
 }finally{d.close();}
 return {marker,m,protection};
}
function recoverActivationRollback(args,ledger,verified) {
 const file=join(args.targetDir,TARGET_DATABASE_FILE),journal=file+'-journal';
 if(!fs.existsSync(journal))return;
 // 真实中断的 SQLite 事务可能仅为回滚自身 journal 就需要写权限；
 // 绝不恢复来历不明的 journal，也不接受其结果。
 plainRestorePath(journal);
 const proof=maintenanceEvidence(args,ledger,verified);if(!proof)throw restoreError('restore_maintenance_invalid');
 if([file+'-wal',file+'-shm'].some(p=>fs.existsSync(p)))throw restoreError('restore_maintenance_invalid');
 const recovery=new DatabaseSync(file);try{
  recovery.prepare('SELECT COUNT(*) n FROM sqlite_master').get();recovery.exec('BEGIN IMMEDIATE');
  if(digestFile(file).sha256!==proof.m.publishedDigest||!identitySame(plainRestorePath(file),proof.m.targetIdentity))throw restoreError('restore_maintenance_invalid');
  // 主库页面尚未溢写时，SQLite 可能保留非 hot journal；
  // 持有实际写入保留锁时，精确原始字节可证明它无害。
  if(fs.existsSync(journal)){plainRestorePath(journal);fs.unlinkSync(journal);}
  recovery.exec('ROLLBACK');
 }finally{if(recovery.isTransaction)recovery.exec('ROLLBACK');recovery.close();}
 if(digestFile(file).sha256!==proof.m.publishedDigest||!identitySame(plainRestorePath(file),proof.m.targetIdentity)||fs.existsSync(journal))throw restoreError('restore_maintenance_invalid');
}
function verifyActivatedTarget(conn,{receipt,op,binding,backupDir,targetDir,operationId}) {
 const facts=inspectDatabase(conn),s=assertRestoreControl(conn).row,a=readRestoreActivation(conn),ids=controlSnapshot(conn);
 if(s.target_instance_id!==receipt.targetInstanceId||s.restore_operation_id!==operationId||s.source_backup_digest!==op.backupDigest||s.ledger_binding_digest!==binding||s.target_binding_digest!==op.targetBindingDigest||a.receiptDigest!==restoreHash(receipt)||a.publishedDigest!==receipt.target.database.sha256||facts.structure.schemaVersion!==5||ids.auditInstanceId!==a.auditInstanceId||ids.batchInstanceId!==a.batchInstanceId||inspectAuditSchema(conn).version!==2||inspectBatchSchema(conn).version!==3)throw restoreError('restore_activation_invalid');
 const protection=verifyBackup({backupDir:a.protectionDir});
 if(!protection.ok||protection.manifestFileSha256!==a.protectionDigest||protection.manifest.snapshot.sha256!==a.protectionSnapshotDigest)throw restoreError('restore_activation_invalid');
 const point=new DatabaseSync(join(a.protectionDir,SNAPSHOT_FILE),{readOnly:true});
 try{
  const p=assertRestoreControl(point).row;
  if(p.write_state!=='pending'||p.target_instance_id!==s.target_instance_id||p.restore_operation_id!==operationId||p.source_backup_digest!==s.source_backup_digest||p.ledger_binding_digest!==binding||p.target_binding_digest!==s.target_binding_digest)throw restoreError('restore_activation_invalid');
  verifyRestorePreservation(join(backupDir,SNAPSHOT_FILE),point,receipt);
  const before=inspectDatabase(point);
  if(before.structure.schemaVersion!==receipt.target.coreVersion||restoreCanonical(before.components.map(({name,version,structureDigest,contentDigest})=>({name,version,structureDigest,contentDigest})).sort((a,b)=>a.name<b.name?-1:1))!==restoreCanonical(receipt.target.components))throw restoreError('restore_activation_invalid');
 }finally{point.close();}
 const audit=conn.prepare('SELECT * FROM audit_database_instances WHERE is_active=1').get();
 if(receipt.target.auditInstanceId!==null?(audit.instance_id!==receipt.target.auditInstanceId||audit.parent_instance_id!==receipt.source.auditInstanceId):(audit.parent_instance_id!==null||audit.note_code!=='initial'))throw restoreError('restore_activation_invalid');
 const batch=conn.prepare('SELECT * FROM local_batch_database_instances WHERE is_active=1').get();
 if(batch.write_state!=='ready'||batch.audit_instance_id!==audit.instance_id||(receipt.target.batchInstanceId!==null?(batch.instance_id!==a.batchInstanceId||batch.instance_id!==receipt.target.batchInstanceId||batch.parent_instance_id!==receipt.source.batchInstanceId):(batch.instance_id!==a.batchInstanceId||batch.origin!=='initial'||batch.parent_instance_id!==null)))throw restoreError('restore_activation_invalid');
 // 已有绑定路径不可变；后续普通任务可增加自己的绑定。
 for(const o of a.outputs){const b=conn.prepare('SELECT * FROM local_batch_job_bindings WHERE database_instance_id=? AND job_id=?').get(a.batchInstanceId,o.jobId);if(!b||b.output_state!=='bound'||b.output_root!==o.root)throw restoreError('restore_activation_invalid');}
 for(const i of a.inputs){const b=conn.prepare('SELECT * FROM local_batch_input_bindings WHERE database_instance_id=? AND input_key=?').get(a.batchInstanceId,i.inputKey);if(!b||b.mode!==i.mode||b.source_path!==i.source)throw restoreError('restore_activation_invalid');}
 return a;
}

/** 严格只读准入。持久发布未完成时须先核对解决。 */
export async function checkRestoreTarget(args={}) {
 let ledger,conn;
 try{
  activationContract(args);
  const verified=verifyBackup({backupDir:args.backupDir});if(!verified.ok)return {...verified,stage:'verify'};
  ledger=openRestoreLedger(args.ledgerPath,{readOnly:true});
  const op=getRestoreOperation(ledger,args.operationId);if(op?.status!=='succeeded')throw restoreError('restore_reconcile_pending');
  const e=receiptEvidence(args,ledger,verified);
  conn=new DatabaseSync(e.file,{readOnly:true});const state=assertRestoreControl(conn).row;
  const activation=state.write_state==='ready'?readRestoreActivation(conn):undefined;
  const plan=args.plan?Intent.validateRestorePlan(conn,args.plan,{...args,activation}):null;
  if(state.write_state==='ready'&&plan){
   if(activation.planDigest!==plan.planDigest)throw restoreError('restore_plan_conflict');
   if(restoreCanonical(plan.inputs)!==restoreCanonical(activation.inputs))throw restoreError('restore_target_binding_mismatch');
   for(const o of activation.outputs)if(!identitySame(o.identity,plainRestorePath(o.root,{directory:true})))throw restoreError('restore_target_binding_mismatch');
  }
  return {ok:true,status:'ok',writeState:state.write_state,targetInstanceId:state.target_instance_id,operationId:args.operationId,coreVersion:schemaVersion(conn),jobs:Intent.restorePlanRequirements(conn),...(plan?{planDigest:plan.planDigest}:{})};
 }catch(e){return {ok:false,status:'rejected',code:e.code??'restore_verify_failed'};}finally{conn?.close();ledger?.close();}
}

/** 唯一的激活权限入口：单一目标、单一保留锁、固定迁移、完整绑定、仅追加锚点与 ready 在同一业务事务完成。 */
export async function activateRestoreTarget(args={}) {
 let ledger,conn,cap,commitStarted=false;
 try{
  activationContract(args,{activate:true});
  const verified=verifyBackup({backupDir:args.backupDir});if(!verified.ok)return {...verified,stage:'verify'};
  ledger=openRestoreLedger(args.ledgerPath,{readOnly:true});
  const op=getRestoreOperation(ledger,args.operationId);if(op?.status!=='succeeded')throw restoreError('restore_reconcile_pending');
  recoverActivationRollback(args,ledger,verified);
  const e=receiptEvidence(args,ledger,verified),before=plainRestorePath(e.file);
  if(!identitySame(before,e.receipt.target.database.identity))throw restoreError('restore_target_binding_mismatch');
  conn=new DatabaseSync(e.file);conn.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
  if(conn.isTransaction)throw restoreError('restore_transaction_conflict');
  const released=assertRestoreControl(conn).row.write_state==='ready'?readRestoreActivation(conn):undefined,initial=Intent.validateRestorePlan(conn,args.plan,{...args,activation:released});
  if(assertRestoreControl(conn).row.write_state==='ready'){
   const a=readRestoreActivation(conn);
   if(a.planDigest!==initial.planDigest||a.protectionDir!==args.outDir)throw restoreError('restore_plan_conflict');
   if(restoreCanonical(initial.inputs)!==restoreCanonical(a.inputs))throw restoreError('restore_target_binding_mismatch');
   for(const o of a.outputs){const id=plainRestorePath(o.root,{directory:true});if(!identitySame(id,o.identity))throw restoreError('restore_target_binding_mismatch');}
   return {ok:true,status:'ok',replayed:true,targetInstanceId:e.targetInstanceId,planDigest:initial.planDigest};
  }
  const previous=maintenanceEvidence(args,ledger,verified);
  if(previous&&previous.m.planDigest!==initial.planDigest)throw restoreError('restore_plan_conflict');
  if(!previous&&fs.existsSync(args.outDir))throw restoreError('target_exists');
  conn.exec('BEGIN IMMEDIATE');
  if(!identitySame(before,plainRestorePath(e.file))||digestFile(e.file).sha256!==e.receipt.target.database.sha256)throw restoreError('restore_target_binding_mismatch');
  // 取得写入保留锁后重读全部计划选择，不接受调用者提供校验器。
  const checked=Intent.validateRestorePlan(conn,args.plan,args);
  if(checked.planDigest!==initial.planDigest)throw restoreError('restore_plan_conflict');
  const created=previous?null:createBackup({dbPath:e.file,outDir:args.outDir});if(created&&!created.ok)throw restoreError('restore_protection_failed');
  const protection=verifyBackup({backupDir:args.outDir});
  if(!protection.ok||protection.manifestFileSha256!==digestFile(join(args.outDir,MANIFEST_FILE)).sha256||created&&restoreCanonical(created.manifest)!==restoreCanonical(protection.manifest))throw restoreError('restore_protection_failed');
  assertBackupSourceConnection(conn,protection.manifest);
  if(!identitySame(before,plainRestorePath(e.file)))throw restoreError('restore_target_binding_mismatch');
  const state=assertRestoreControl(conn).row;
  const maintenance={version:1,targetInstanceId:state.target_instance_id,operationId:args.operationId,receiptDigest:restoreHash(e.receipt),publishedDigest:e.receipt.target.database.sha256,targetIdentity:{dev:before.dev,ino:before.ino},planDigest:checked.planDigest,protectionDir:args.outDir,protectionDigest:protection.manifestFileSha256,protectionSnapshotDigest:protection.manifest.snapshot.sha256,anchorDigest:null};
  const maintenanceFile=join(args.targetDir,MAINTENANCE_FILE);
  if(!previous)writeSyncedFile(maintenanceFile,restoreCanonical(maintenance)+'\n','restore_fsync_failed');
  cap=Object.freeze(Object.create(null));restoreCapabilities.set(cap,{db:conn,file:e.file,identity:before,targetInstanceId:state.target_instance_id,operationId:state.restore_operation_id,ledgerBindingDigest:state.ledger_binding_digest,backupDigest:state.source_backup_digest,targetBindingDigest:state.target_binding_digest});
  await upgradeRestoreImportSchema(conn,{capability:cap,backup:{path:join(args.outDir,SNAPSHOT_FILE),bytes:protection.manifest.snapshot.bytes}});
  upgradeRestoreAuditSchema(conn,{capability:cap});
  await upgradeRestoreBatchSchema(conn,{capability:cap});
  const active=readBatchInstance(conn),at=new Date().toISOString();
  // 不含 audit 的 batch3 曾是合法发布；这里只绑定其 active NULL 映射。
  if(active.audit_instance_id===null)conn.prepare('UPDATE local_batch_database_instances SET audit_instance_id=? WHERE instance_id=? AND audit_instance_id IS NULL').run(currentAuditInstanceId(conn),active.instance_id);
  for(const o of checked.outputs){
   if(!fs.existsSync(o.root))fs.mkdirSync(o.root);
   const id=plainRestorePath(o.root,{directory:true});if(o.identity&&!identitySame(id,o.identity))throw restoreError('restore_target_binding_mismatch');o.identity={dev:id.dev,ino:id.ino};
   conn.prepare("UPDATE local_batch_job_bindings SET output_state='bound',output_root=?,bound_at=? WHERE database_instance_id=? AND job_id=?").run(o.root,at,active.instance_id,o.jobId);
  }
  for(const i of checked.inputs)conn.prepare('UPDATE local_batch_input_bindings SET mode=?,source_path=?,bound_at=? WHERE database_instance_id=? AND input_key=?').run(i.mode,i.source,at,active.instance_id,i.inputKey);
  for(const j of checked.plan.jobs){
   const output=checked.outputs.find(o=>conn.prepare('SELECT job_key FROM local_batch_jobs WHERE id=?').get(o.jobId).job_key===j.jobKey);
   for(const r of j.reports){const stage=conn.prepare('SELECT * FROM local_batch_stages WHERE id=?').get(r.stageId),artifact=conn.prepare('SELECT * FROM local_batch_artifacts WHERE item_id=? AND period=? AND stage_key=?').get(stage.item_id,stage.period,stage.stage_key);
    if(r.action==='rebuild'||r.action==='review'||stage.status==='succeeded'&&(!artifact||!Intent.restoredArtifactPresent(output.root,artifact))){
     conn.prepare("UPDATE local_batch_stages SET status='needs_review',error_code=?,updated_at=? WHERE id=?").run(r.action==='rebuild'?'restore_report_rebuild_requested':'restore_report_file_review',at,stage.id);
    }
   }
  }
  conn.prepare("UPDATE local_batch_stages SET status='needs_review',error_code='restore_financial_unknown' WHERE stage_key NOT LIKE 'report:%' AND (status='running' OR status='needs_review' OR (status='pending' AND attempt>0))").run();
  // 恢复后的报表或中断财务阶段尚待复核时，
  // 只读状态命令不能报告整个作业成功。
  conn.prepare("UPDATE local_batch_items SET status='needs_review',updated_at=? WHERE EXISTS(SELECT 1 FROM local_batch_stages s WHERE s.item_id=local_batch_items.id AND s.status='needs_review')").run(at);
  conn.prepare("UPDATE local_batch_jobs SET status='needs_review',updated_at=? WHERE EXISTS(SELECT 1 FROM local_batch_items i WHERE i.job_id=local_batch_jobs.id AND i.status='needs_review')").run(at);
  const anchor={version:1,targetInstanceId:state.target_instance_id,operationId:args.operationId,receiptDigest:restoreHash(e.receipt),publishedDigest:e.receipt.target.database.sha256,planDigest:checked.planDigest,plan:checked.plan,inputs:checked.inputs,outputs:checked.outputs,protectionDir:args.outDir,protectionDigest:protection.manifestFileSha256,protectionSnapshotDigest:protection.manifest.snapshot.sha256,auditInstanceId:currentAuditInstanceId(conn),batchInstanceId:active.instance_id};
  const anchorFile=join(args.targetDir,RESTORE_ACTIVATION_FILE);
  if(fs.existsSync(anchorFile)){
   // 只有由前次签发者精确记录的孤立对象才可退役；未知对象
   // 或编辑过的同名文件须保留，并阻塞激活。
   plainRestorePath(anchorFile);const old=JSON.parse(fs.readFileSync(anchorFile,'utf8'));
   if(!previous?.m.anchorDigest||restoreHash(old)!==previous.m.anchorDigest||old.targetInstanceId!==state.target_instance_id||old.operationId!==args.operationId||old.receiptDigest!==maintenance.receiptDigest||old.planDigest!==checked.planDigest||old.protectionDigest!==maintenance.protectionDigest)throw restoreError('restore_activation_orphaned');
   fs.unlinkSync(anchorFile);
  }
  const priorBytes=fs.readFileSync(maintenanceFile,'utf8');
  if(priorBytes!==restoreCanonical(previous?previous.m:maintenance)+'\n')throw restoreError('restore_maintenance_invalid');
  const next=join(args.targetDir,'restore-maintenance.next-'+randomUUID());
  writeSyncedFile(next,restoreCanonical({...maintenance,anchorDigest:restoreHash(anchor)})+'\n','restore_fsync_failed');
  plainRestorePath(maintenanceFile);fs.renameSync(next,maintenanceFile);
  writeSyncedFile(anchorFile,restoreCanonical(anchor)+'\n','restore_fsync_failed');
  recordRestoreActivation(conn,{capability:cap,request:anchor});
  conn.prepare("UPDATE local_batch_database_instances SET write_state='ready' WHERE instance_id=?").run(active.instance_id);
  conn.prepare("UPDATE restore_control_state SET write_state='ready',released_at=? WHERE singleton=1 AND write_state='pending'").run(at);
  inspectDatabase(conn);assertPrivateRestoreCapability(conn,cap);
  // 在最终提交边界再次核验来源和目录身份。
  const final=Intent.validateRestorePlan(conn,args.plan,args);
  if(final.planDigest!==checked.planDigest||final.inputs.some((i,n)=>restoreCanonical(i)!==restoreCanonical(checked.inputs[n]))||!identitySame(before,plainRestorePath(e.file)))throw restoreError('restore_target_binding_mismatch');
  for(const o of checked.outputs)if(!identitySame(o.identity,plainRestorePath(o.root,{directory:true})))throw restoreError('restore_target_binding_mismatch');
  commitStarted=true;conn.exec('COMMIT');
  return {ok:true,status:'ok',replayed:false,targetInstanceId:state.target_instance_id,planDigest:checked.planDigest,protectionVerified:true};
 }catch(e){
  if(conn?.isTransaction)try{conn.exec('ROLLBACK');}catch{return {ok:false,status:'unknown',code:'restore_activation_unknown'};}
  else if(commitStarted)return {ok:false,status:'unknown',code:'restore_activation_unknown'};
  return {ok:false,status:'rejected',code:e?.code??'restore_activation_failed'};
 }finally{if(cap)restoreCapabilities.delete(cap);conn?.close();ledger?.close();}
}

/** 恢复使用的固定受保护升级，不接受回调或通用 SQL 权限。 */
export function upgradeRestoreAuditSchema(db,{capability}={}) {
 assertPrivateRestoreCapability(db,capability);
 const s=inspectAuditSchema(db);if(s.state!=='not_installed')assertInstalledSchema(db);
 if(s.version===2)return;
 if(s.state==='not_installed'){
  for(const sql of V1_STATEMENTS)db.exec(sql);
  db.prepare('INSERT INTO audit_components VALUES(?,?,?,?)').run(AUDIT_COMPONENT,1,new Date().toISOString(),'LOCAL-06');
  db.prepare('INSERT INTO audit_database_instances VALUES(?,?,?,?,?)').run(randomUUID(),new Date().toISOString(),null,1,'initial');
 }
 for(const sql of V2_STEPS)db.exec(sql);
 db.prepare('UPDATE audit_components SET version=2 WHERE component=?').run(AUDIT_COMPONENT);
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_batch_database_instances'").get())db.prepare('UPDATE local_batch_database_instances SET audit_instance_id=? WHERE is_active=1 AND audit_instance_id IS NULL').run(currentAuditInstanceId(db));
 assertInstalledSchema(db);
}

/** 仅追加的激活锚点。路径及计划内容保留在本机文件中，审计存储只接收固定技术 ID 和摘要。 */
export function recordRestoreActivation(db,{capability,request}={}) {
 assertPrivateRestoreCapability(db,capability);
 const r=normalizeBinding(db,{context:{action:'restore.activate',actor:'cli',operationId:'activate:'+request.targetInstanceId,attempt:1},scope:{kind:'database',value:null},request},{verifyRestore:()=>assertPrivateRestoreCapability(db,capability)});
 if(db.prepare('SELECT 1 FROM audit_operations WHERE database_instance_id=? AND operation_id=? AND attempt=?').get(r.database_instance_id,r.operation_id,r.attempt))throw fail('audit_operation_conflict');
 r.prepared_at=new Date().toISOString();
 const cols=[...IMMUTABLE_OPERATION_COLUMNS,'state'];
 db.prepare(`INSERT INTO audit_operations (${cols.join(',')}) VALUES(${cols.map(()=>'?').join(',')})`).run(...IMMUTABLE_OPERATION_COLUMNS.map(k=>r[k]),'pending');
 const spec={state:'succeeded',resultCode:'ok',reasonCode:'none',targets:targetsOfRow(r)};
 const event=terminalEvent(r,spec);
 db.prepare(event.sql).run(...event.parameters);
 const persisted=db.prepare('SELECT * FROM audit_events WHERE event_id=?').get(event.id);
 const update=terminalUpdate(r,spec,persisted);
 if(db.prepare(update.sql).run(...update.parameters).changes!==1)throw fail('audit_operation_conflict');
 assertInstalledSchema(db);
}

export function markAuditInstanceFork(db,{capability,createdAt=new Date().toISOString()}={}){
 assertPrivateRestoreCapability(db,capability);const parent=assertInstalledSchema(db).activeInstanceId,id=randomUUID();
 db.exec('UPDATE audit_database_instances SET is_active=0 WHERE is_active=1');
 db.prepare('INSERT INTO audit_database_instances VALUES(?,?,?,?,?)').run(id,createdAt,parent,1,'restore-new');assertInstalledSchema(db);return id;
}

/** 仅供恢复的固定精确升级，在签发者持有的保护点下执行。 */
export async function upgradeRestoreBatchSchema(db,{capability}={}) {
 const {assertBatchSchema}=await import('./local-batch-schema.mjs');
 assertPrivateRestoreCapability(db,capability);
 const s=inspectBatchSchema(db);if(s.state!=='not_installed')assertBatchSchema(db);
 if(s.version===3)return;
 if(s.state==='not_installed'){
  for(const sql of SCHEMA_STATEMENTS)db.exec(sql);
  db.prepare('INSERT INTO local_batch_component VALUES(?,?,?,?)').run(LOCAL_BATCH_COMPONENT,1,nowIso(),'LOCAL-07');
 }
 // 复制来的 v1/v2 执行权限，在此显式目标上不具权威性。
 if(s.version===1||s.version===2)db.exec("DELETE FROM local_batch_locks; UPDATE local_batch_stages SET status='needs_review' WHERE status='running'");
 if(s.version<2){
  for(const sql of V2_STATEMENTS)db.exec(sql);
  const {id,auditId,at}=initialBatchInstance(db);
 db.prepare(initialInstanceSql).run(id,auditId,at);
 for(const row of initialBatchBindings(db,id,at)) db.prepare(row.sql).run(...row.args);
 }
 for(const sql of V3_STATEMENTS)db.exec(sql);
 db.exec('INSERT INTO local_batch_lock_epochs SELECT resource_key,fencing_token FROM local_batch_locks');
 db.prepare('UPDATE local_batch_component SET version=3 WHERE component=?').run(LOCAL_BATCH_COMPONENT);
 const audit=inspectAuditSchema(db),active=db.prepare('SELECT * FROM local_batch_database_instances WHERE is_active=1').get();
 if(active.audit_instance_id===null)db.prepare('UPDATE local_batch_database_instances SET audit_instance_id=? WHERE instance_id=?').run(audit.activeInstanceId,active.instance_id);
 assertBatchSchema(db);
}

/** 仅供恢复的固定精确迁移。私有签发者先验证其持有的官方保护备份，再向此入口交付一次性能力。 */
export async function upgradeRestoreImportSchema(db, { capability, backup } = {}) {
  const {MIGRATIONS}=await import('./import-migrations.mjs');
  assertPrivateRestoreCapability(db, capability);
  const from = schemaVersion(db);
  if (![3,4,5].includes(from)) throw new Error('migration_failed');
  if (from === 5) return;
  if (!backup || typeof backup.path !== 'string' || !Number.isSafeInteger(backup.bytes)) throw new Error('migration_failed');
  db.prepare('INSERT INTO schema_backups(version,path,created_at,bytes,integrity,note) VALUES(?,?,?,?,?,?)')
    .run(5,backup.path,nowIso(),backup.bytes,'ok','pre-migration');
  for (const migration of MIGRATIONS) {
    if (migration.version <= from) continue;
    for (const step of migration.steps) typeof step === 'function' ? step(db) : db.exec(step);
    db.prepare('INSERT INTO schema_migrations(version,applied_at,note) VALUES(?,?,?)').run(migration.version,nowIso(),migration.note);
  }
  assertPrivateRestoreCapability(db, capability);
}
