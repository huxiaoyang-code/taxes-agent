// local-batch-storage.mjs — 持久批量任务（LOCAL-07）的存储层：manifest 校验 / 任务 / 阶段 /
// 锁与 fencing / 输入快照 / 报表产物元数据 / 状态汇总。
//
// 设计约束：
// 1) 本文件**不** import db.mjs（也不 import accounting / import-incremental 等会打开 DB 的模块）。
//    所有函数显式接收 node:sqlite 的 DatabaseSync 句柄，因此 CLI 可以在「只解析参数 + 只读检查
//    数据目录」之后才决定是否打开 / 迁移业务库；status 只读命令也只使用本文件。
// 2) 任务、阶段、锁、输入快照、产物元数据全部落在**同一个** workbench.db（local_batch_ 前缀 +
//    独立 component 版本表），这样业务状态与 checkpoint 处于同一备份时点。不另建队列 DB。
// 3) 现库安装 / v1/v2→v3 必须显式 async installBatchSchema 并经官方一致备份保护。
//    同步 ensure 只校验严格v3，或在**显式新目标**（没有任何 workbench.db）上初始化结构，
//    且必须持有本进程 claimFreshDataDir 的独占回执（O_EXCL 标记 + 库文件 dev/ino 绑定）；
//    布尔 fresh / 自造回执无效。已有库不自动建表 / 升级；零字节 / 非产品库不能偷当fresh。
// 4) 同账套跨进程互斥用数据库行锁 + 单调 fencing token + 租约；租约过期不等于旧执行者已死：
//    PID 仍存活或权限不确定时保守拒绝（owner_active），只有「租约过期且 PID 已确认不存在」才接管
//    并递增 fence，旧 token 的任何提交都会被事务内 fence 校验拒绝。
export { isProcessAlive, assertBatchMaintenanceReady } from './local-batch-maintenance.mjs';
import { isProcessAlive, assertBatchMaintenance } from './local-batch-maintenance.mjs';
export { acquireLock, renewLock, releaseLock, assertFence } from './local-write-lock.mjs';
import { assertFence } from './local-write-lock.mjs';
import { initialBatchInstance, initialInstanceSql, initialBatchBindings } from './local-batch-bindings.mjs';
import { join, resolve, parse, basename, dirname } from 'node:path';
import {
  existsSync, statSync, lstatSync, realpathSync, readdirSync, mkdirSync, readFileSync,
  unlinkSync, openSync, fstatSync, writeFileSync, closeSync
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import * as guard from './database-open-guard.mjs';
import { assertRestoreWritable, plainRestorePath, inspectRestoreControl, readRestoreActivation } from './local-restore-control.mjs';
import { hasActiveAuditExecution, readAuditDatabasePath, withAuditSavepoint } from './local-audit-storage.mjs';
import { randomUUID } from 'node:crypto';
import { assertWriteCommitFence } from './local-commit-fence.mjs';
import {
  STAGE_STATUS, FAIL, LOCAL_BATCH_TABLES, LOCAL_BATCH_COMPONENT, sameCanonicalPath,
  batchError, readSavedJson, batchReportRowsValid, sha256, canonicalJson, readBatchVersion,
  readBatchInstance, inspectBatchSchema, assertBatchSchema, SCHEMA_STATEMENTS, V2_STATEMENTS,
  V3_STATEMENTS, parseManifest, JOB_STATUS, ITEM_STATUS, MANIFEST_LIMITS, buildManifestPlan,
  STAGE_KEYS
} from './local-batch-schema.mjs';

export { LOCAL_BATCH_COMPONENT, LOCAL_BATCH_V1_TABLES, LOCAL_BATCH_V2_TABLES, LOCAL_BATCH_TABLES, STAGE_STATUS, JOB_STATUS, ITEM_STATUS, REPORT_KINDS, REPORT_FORMATS, STAGE_KEYS, sha256, batchError, canonicalJson, batchSchemaFacts, batchComponentContract, validResourceKey, inspectBatchSchema, assertBatchSchema, readBatchInstance, MANIFEST_LIMITS } from './local-batch-schema.mjs';

export const LOCAL_BATCH_SCHEMA_VERSION = 3;

/** 新建目标的所有权标记文件：与 workbench.db 同目录，只在「建立批量结构」窗口内存在。 */
export const FRESH_CLAIM_MARKER = ".local-batch-create";

const TERMINAL_OK = new Set([STAGE_STATUS.SUCCEEDED, STAGE_STATUS.NOT_APPLICABLE]);

const TERMINAL = new Set([
  STAGE_STATUS.SUCCEEDED, STAGE_STATUS.NOT_APPLICABLE, STAGE_STATUS.FAILED,
  STAGE_STATUS.NEEDS_REVIEW, STAGE_STATUS.BLOCKED_DEPENDENCY, STAGE_STATUS.CANCELLED,
]);

// ---------------------------------------------------------------- 小工具
export const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------- 数据目录 / 依赖检查
const CORE_TABLES = ["account_sets", "accounts", "vouchers", "voucher_entries"];

/** SQLite 并发竞争下可重试的错误（不是库损坏）：另一个执行者正在写 / 正关闭连接并清理 -wal、-shm。 */
const TRANSIENT_LOCK = /database is locked|database table is locked|unable to open database file|disk I\/O error/i;

/** 同步短睡（CLI 单线程，只用于有限次重试，不引入异步边界）。 */
function sleepSync(ms) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, ms);
}

/**
 * 只读检查数据目录，决定「是否可以由本包初始化结构」。
 * 不 import db.mjs（db.mjs 一 import 就会自动打开并迁移核心库）。
 * 并发场景（两个 CLI 同时 start）：另一个进程正在写、或正在关闭连接并清理 `-wal` / `-shm` 时，
 * 只读探测会瞬时拿到 `database is locked`，这不是库损坏，也不应报成 `database_unreadable`。
 * 因此这里做**有限次**重试（最多 4 次）；仍失败就如实返回不可读（fail-closed，不猜）。
 *
 * 重试预算如实说明（不夸大）：每个连接都尝试 `busy_timeout = 5000`（毫秒），最多 4 次尝试，
 * 重试之间的额外同步短睡合计 300ms（50 + 100 + 150），**没有** < 1 秒或其它总时长截止保证；
 * 单次 `inspectDataDir` 的墙钟时间取决于持锁方，可能远大于 1 秒。
 * 独立审查的真实观察（非推断）：用另一份 DELETE-journal 模式的 SQLite 库以 `BEGIN EXCLUSIVE` 持锁，
 * 另一子进程单次 `inspectDataDir` 实测 29812ms（外层 wall 29867ms），最终返回
 * `readable = false` / `error = "database is locked"`。该数字只描述那一次观测，不能推成
 * 「每个环境固定 30 秒」或「总有 20 秒上限」。产品未要求 < 1 秒，本轮不新增 deadline、不改行为。
 */
export function inspectDataDir(dataDir) {
  if (typeof dataDir !== "string" || !dataDir) FAIL("data_dir_required");
  const dbPath = join(dataDir, "workbench.db");
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const exists = existsSync(dbPath);
  const result = {
    dbPath, exists, bytes: 0, wal: existsSync(walPath), shm: existsSync(shmPath),
    coreVersion: null, batchVersion: null, tables: [], hasBusinessContent: false, readable: null,
  };
  if (!exists) return result;
  result.bytes = statSync(dbPath).size;
  if (result.bytes === 0) { result.readable = true; return result; }
  const attempts = 4;
  for (let attempt = 1; ; attempt += 1) {
    let probe;
    try {
      probe = new DatabaseSync(dbPath, { readOnly: true });
      try { probe.exec("PRAGMA busy_timeout = 5000"); } catch { /* 只读连接不允许设置时忽略 */ }
      result.tables = probe.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).all().map((r) => r.name);
      result.coreVersion = null;
      result.batchVersion = null;
      result.hasBusinessContent = false;
      if (result.tables.includes("schema_migrations")) {
        result.coreVersion = Number(probe.prepare(`SELECT COALESCE(MAX(version),0) AS v FROM schema_migrations`).get()?.v || 0);
      }
      if (result.tables.includes(LOCAL_BATCH_TABLES[0])) {
        const row = probe.prepare(`SELECT version FROM local_batch_component WHERE component=?`).get(LOCAL_BATCH_COMPONENT);
        result.batchVersion = row ? Number(row.version) : 0;
      }
      const business = CORE_TABLES.filter((name) => result.tables.includes(name));
      if (business.length) {
        result.hasBusinessContent = true;
        try {
          const sets = Number(probe.prepare(`SELECT COUNT(*) AS n FROM account_sets`).get()?.n || 0);
          result.businessRows = sets;
        } catch { result.businessRows = null; }
      }
      result.readable = true;
      result.error = undefined;
      break;
    } catch (error) {
      result.readable = false;
      result.error = error?.message || String(error);
      if (attempt >= attempts || !TRANSIENT_LOCK.test(result.error)) break;
      sleepSync(50 * attempt);
    } finally {
      try { probe?.close(); } catch { /* 只读探测关闭失败不影响结果 */ }
    }
  }
  return result;
}

/**
 * 数据目录路径身份校验：必须是真实目录，不能是符号链接 / junction，
 * realpath 必须与显式路径一致（防止指到别的目录 / 别人的库）。
 * 目录不存在时不报错（由调用方决定是否允许新建）。
 */
export function assertDataDirIdentity(dataDir) {
  if (typeof dataDir !== "string" || !String(dataDir).trim()) FAIL("data_dir_required");
  const resolved = resolve(dataDir);
  if (resolved === parse(resolved).root) FAIL("data_dir_invalid", {}, "--data-dir 不能是文件系统根目录");
  let stat;
  try { stat = lstatSync(resolved); } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, path: resolved };
    FAIL("data_dir_unreadable", { dataDir: basename(resolved) }, "数据目录无法读取");
  }
  if (stat.isSymbolicLink()) FAIL("data_dir_alias", { dataDir: basename(resolved) }, "--data-dir 不能是符号链接 / junction");
  if (!stat.isDirectory()) FAIL("data_dir_invalid", { dataDir: basename(resolved) }, "--data-dir 必须是目录");
  let real;
  try { real = realpathSync(resolved); } catch { FAIL("data_dir_unreadable", { dataDir: basename(resolved) }); }
  if (!sameCanonicalPath(real, resolved)) {
    FAIL("data_dir_alias", { dataDir: basename(resolved) }, "--data-dir 解析后的真实目录与显式路径不一致（别名 / junction）");
  }
  return { exists: true, path: resolved, realPath: real };
}

/**
 * 判断是否可以安全初始化：只允许「数据目录里根本没有 workbench.db」的显式新目标。
 * 已有库一律要求先走 LOCAL-06 一致备份（依赖未合并时返回 dependency_unavailable）。
 * 注意：**零字节 workbench.db 也按既有库拒绝**（不能以「文件为空」绕过现库门槛）。
 */
export function assertInitializable(dataDir) {
  const identity = assertDataDirIdentity(dataDir);
  const resolved = identity.path;
  const state = inspectDataDir(resolved);
  if (!state.readable && state.exists) {
    FAIL("database_unreadable", { dataDir: basename(resolved), reason: state.error }, "数据目录中的 workbench.db 无法只读打开");
  }
  if (!state.exists) return { fresh: true, state };
  if (state.batchVersion === LOCAL_BATCH_SCHEMA_VERSION) return { fresh: false, state };
  if (state.batchVersion === null || state.batchVersion === 0) {
    FAIL(
      "migration_requires_backup",
      {
        dataDir: basename(resolved), dependency: "LOCAL-06 createBackup/verifyBackup", status: "dependency_unavailable",
        batchVersion: state.batchVersion, coreVersion: state.coreVersion, hasBusinessContent: state.hasBusinessContent,
        bytes: state.bytes,
      },
      "请先执行 install --data-dir <目录> --out-dir <全新备份目录>：既有库安装需要官方一致备份",
    );
  }
  FAIL("migration_requires_backup", {
    dataDir: basename(resolved), dependency: "LOCAL-06 createBackup/verifyBackup", status: "dependency_unavailable",
    batchVersion: state.batchVersion, target: LOCAL_BATCH_SCHEMA_VERSION,
  });
}

// ---------------------------------------------------------------- 新建目标独占事实
// 创建事实（目录 / 库路径 / 标记路径 / fstat(fd) 身份 / nonce / 创建句柄）只保存在
// database-open-guard.mjs 的模块私有 WeakMap 里；本模块对外只持有「空 token」。
// 因此调用方改 token 字段、改嵌套值、复制 / 伪造 / 删字段都不能改变授权目标。
// 页 1 种子也由 guard 用**创建时持有的 fd** 写入（不经路径重新打开）：按路径替换 / ABA 换回
// 都不能让这段写入落到外部文件上。

/**
 * 原子占有「显式新目标」：不存在则创建目录，然后以 O_EXCL 建立所有权标记与库文件。
 * 只有拿到回执的进程才拥有「本次亲手创建」资格；并发的另一个进程会稳定失败，
 * 只有在其能确认完整已初始化批量结构时才允许按已有库路径继续（由调用方判断）。
 * 返回的 token 不携带任何可变授权字段（内部事实见 database-open-guard.mjs）。
 */
export function claimFreshDataDir(dataDir, { pid = process.pid, allowUnrelatedFiles = false } = {}) {
  if (typeof dataDir !== "string" || !String(dataDir).trim()) FAIL("data_dir_required");
  const resolved = resolve(dataDir);
  if (resolved === parse(resolved).root) FAIL("data_dir_invalid", {}, "--data-dir 不能是文件系统根目录");
  if (existsSync(resolved)) {
    assertDataDirIdentity(resolved);
    const entries = readdirSync(resolved);
    if (entries.includes(FRESH_CLAIM_MARKER)) {
      FAIL("fresh_target_claimed", { dataDir: basename(resolved) },
        "新目标已被另一个执行者占用：不帮忙修半库；可稍后重试或确认结构完整后按已有库继续");
    }
    if (existsSync(join(resolved, "workbench.db"))) {
      FAIL("fresh_target_not_fresh", { dataDir: basename(resolved) }, "目标已有 workbench.db：不接受新建占用");
    }
    // 工作台可把新库放在有资料的目录内；保留的数据库、恢复标记及 SQLite 副文件不能沿用。
    const reserved = name => /^(?:workbench\.db(?:$|-)|\.local-batch-create$|\.local-backup-incomplete$|\.restore-incomplete$|\.partial-|restore(?:-activation)?\.json$)/i.test(name);
    if (allowUnrelatedFiles ? entries.some(reserved) : entries.length) {
      FAIL("data_dir_not_empty", { dataDir: basename(resolved), entryCount: entries.length },
        "显式新目标必须为空目录（拒绝在他人目录中创建库）");
    }
  } else {
    mkdirSync(resolved, { recursive: true });
    assertDataDirIdentity(resolved);
  }
  const markerPath = join(resolved, FRESH_CLAIM_MARKER);
  // nonce 是 31 位正整数（写进页 1 的 user_version）。它是**本地随机识别标记**，不是秘密认证凭据：
  // 所有权标记 JSON、页 1 头部与 describeFreshClaim / 测试诊断都会出现它；真正授权来自
  // database-open-guard.mjs 的私有 WeakMap + 创建 fd + 实际连接 / 路径核验。
  const nonce = guard.newClaimNonce();
  const dbPath = join(resolved, "workbench.db");
  const markerContent = JSON.stringify({ nonce, pid, at: nowIso() });

  /**
   * 只删除「O_EXCL 创建时并就被证明属于本进程、且内容仍是本进程写下的那份」的所有权标记。
   * nonce 会明文出现在标记 JSON / 页 1 / 诊断输出里，**不是秘密**，所以「内容命中 nonce」不能当
   * 删除依据：同一个 nonce 的新文件对象（哪怕字节完全相同）或加了额外字段的外部标记都必须保留。
   * 因此本地身份只允许来自**创建时**的 `fstat(markerFd)` 快照（由调用方传入），绝不在这里按路径重新认领当前对象。
   */
  function discardOwnMarker(markerIdentity) {
    if (!markerIdentity) return false;
    try {
      const stat = lstatSync(markerPath);
      if (stat.isSymbolicLink() || !stat.isFile()) return false;
      if (String(stat.dev) !== String(markerIdentity.dev)) return false;
      if (String(stat.ino) !== String(markerIdentity.ino)) return false;
      if (readFileSync(markerPath, "utf8") !== markerContent) return false;
      unlinkSync(markerPath);
      return true;
    } catch {
      return false; // 标记被替换 / 删除 / 内容被改写：不碰他人对象
    }
  }

  let markerFd;
  try {
    markerFd = openSync(markerPath, "wx");
  } catch (error) {
    if (error?.code === "EEXIST") FAIL("fresh_target_claimed", { dataDir: basename(resolved) });
    throw batchError("fresh_target_claim_failed", { reason: error?.code || String(error) });
  }
  // 所有权标记同样要绑定**创建时的不可变事实**：O_EXCL 之后立刻用创建 fd `fstat` 抓身份，
  // 之后把同一个 fd 交给 guard 存进模块私有 facts（删除 / 校验时只比对这份身份 + 期望内容）。
  // 取不到身份时**不删**任何标记（不能拿「该路径刚被本进程 O_EXCL 建过」当删除依据）。
  let markerIdentity = null;
  try {
    const markerStat = fstatSync(markerFd);
    if (!markerStat.isFile()) {
      throw Object.assign(new Error("ownership marker is not a regular file"), { code: "marker_not_file" });
    }
    markerIdentity = { dev: String(markerStat.dev), ino: String(markerStat.ino) };
    writeFileSync(markerFd, markerContent, "utf8");
  } catch (error) {
    try { closeSync(markerFd); } catch { /* 句柄关闭失败不影响结论 */ }
    if (!markerIdentity) {
      throw batchError("fresh_claim_cleanup_required", {
        status: "manual_review_required", stage: "marker", reason: error?.code || String(error),
        dataDir: basename(resolved),
      }, "独占创建所有权标记后无法读取创建句柄身份：已保留标记现场，请人工核对后再继续");
    }
    discardOwnMarker(markerIdentity);
    throw batchError("fresh_target_claim_failed", {
      stage: "marker", reason: error?.code || String(error),
    }, "写入所有权标记失败");
  }
  // 同时原子创建库文件本身（O_EXCL），并**保留这个创建句柄**：guard 用 fstat(fd) 登记身份、
  // 用同一个 fd 写入页 1 种子，因此「探测后文件被替换 / ABA 换回」既不能通过身份校验，
  // 也不能把种子写进外部对象。
  let dbFd;
  try {
    dbFd = openSync(dbPath, "wx");
  } catch (error) {
    // 此刻标记创建句柄还**没有移交给 guard**（facts 未登记），因此本分支必须自己可靠关闭它，
    // 且与本进程能否删除标记无关：标记被换成外部对象时也要关闭自己的 fd，不能泄漏到进程结束。
    try { closeSync(markerFd); } catch { /* 句柄关闭失败不影响结论 */ }
    // 只清「创建身份 + 期望内容」都对得上的自己的标记；标记被换成别的内容 / 别的对象时保留现场。
    discardOwnMarker(markerIdentity);
    if (error?.code === "EEXIST") FAIL("fresh_target_claimed", { dataDir: basename(resolved) }, "目标库文件已被其它执行者创建");
    throw batchError("fresh_target_claim_failed", { reason: error?.code || String(error) });
  }
  let created;
  try { created = fstatSync(dbFd); } catch (error) {
    try { closeSync(dbFd); } catch { /* 句柄异常关闭失败不影响结论 */ }
    try { closeSync(markerFd); } catch { /* 标记句柄关闭不影响保留在现场的文件 */ }
    // fstat 失败 → 本进程拿不到任何创建身份证明：既不删库文件（可能已被换成外部对象），
    // 也不删所有权标记，保留现场并明确要求人工核对。不使用「该路径曾被本进程创建过」作为删除依据。
    throw batchError("fresh_claim_cleanup_required", {
      status: "manual_review_required", reason: error?.code || String(error), dataDir: basename(resolved),
    }, "独占创建后无法读取创建句柄身份：已保留库文件与所有权标记现场，请人工核对后再继续");
  }
  let token = null;
  try {
    token = guard.createFreshClaimFacts({
      dataDir: resolved, dbPath, markerPath, pid, nonce,
      identity: { dev: String(created.dev), ino: String(created.ino) }, fd: dbFd,
      markerFd, markerIdentity, markerContent,
    });
    guard.stampFreshClaimNonce(token);
    return token;
  } catch (error) {
    // 所有失败固定保留DB/WAL/SHM（含空文件/已写种子），不探测SQLite或删除库。
    // 只关闭本次创建fd、释放仍由创建身份和期望字节证明属于自己的marker。
    if (token) {
      try { guard.releaseFreshClaimFacts(token, { preserveDatabase: true }); } catch { /* 保留现场 */ }
    } else {
      try { closeSync(dbFd); } catch { /* 句柄关闭失败不影响结论 */ }
      try { closeSync(markerFd); } catch { /* 句柄关闭失败不影响结论 */ }
      discardOwnMarker(markerIdentity);
    }
    throw error;
  }
}

/**
 * 释放本进程所有权标记 / 创建句柄（重复 release 是无副作用的 no-op）。
 * 全部判断只读 guard 的模块私有创建事实；调用方 token 上的字段不参与。
 * 仅删除仍属于本进程的标记、关闭创建 fd；固定保留所有 DB / WAL / SHM 字节（包括空种子）。
 * 不为判断空库而重新打开 SQLite，避免同 inode 外部 WAL 的 SHM 被只读探测改变。
 * 失败后留下的种子用于诊断，不代表该路径可直接按 fresh 重试。
 */
export function releaseFreshClaim(receipt) {
  const result = guard.releaseFreshClaimFacts(receipt, { preserveDatabase: true });
  return result.released === true;
}

/**
 * 绑定「实际打开的库」身份：回执必须是本进程签发，标记仍是自己的，库文件不是符号链接，
 * 连接读到的页 1 nonce 属于本进程，dev/ino 在窗口内不变（guard 内部走 fstat(fd) + 路径复核）。
 */
export function assertFreshReceipt(receipt, db) {
  return guard.assertFreshClaimConnection(receipt, db);
}

/** 定向只读发布/检查点合同，与严格 schema 读取共享。重新读取持久化所有者及元组；传入快照/制品只固定预期字节及身份，不授权写入，也不放宽行有效性要求。 */
export function verifyCurrentReportRows(db,{job,item,stage,snapshot=null,artifact=null}) {
 try {
  const currentJob=getJob(db,job.id),currentItem=getItem(db,item.id),currentStage=getStage(db,stage.id);
  const same=(actual,expected,keys)=>actual&&keys.every(k=>actual[k]===expected[k]);
  if(!same(currentJob,job,['id','job_key','manifest_json','manifest_hash','output_dir'])
    ||!same(currentItem,item,['id','job_id','item_key','enterprise_key','source_system','account_set_id'])
    ||!same(currentStage,stage,['id','item_id','period','stage_key','spec_json','attempt','input_hash']))return {ok:false,reason:'report_evidence_changed'};
  for(const k of ['status','outcome_hash','evidence_json'])if(stage[k]!==undefined&&currentStage[k]!==stage[k])return {ok:false,reason:'report_evidence_changed'};
  const spec=readSavedJson(currentStage.spec_json),key=item.id+':'+stage.period+':'+stage.stage_key;
  const snapshots=db.prepare('SELECT * FROM local_batch_snapshots WHERE item_id=? AND period=? AND kind=?').all(item.id,stage.period,spec.kind);
  const artifactKey=job.job_key+'#'+item.item_key+'#'+stage.period+'#'+stage.stage_key;
  const artifacts=db.prepare('SELECT * FROM local_batch_artifacts WHERE item_id=? AND period=? AND stage_key=? OR artifact_key=?').all(item.id,stage.period,stage.stage_key,artifactKey);
  if(snapshots.length!==1||artifacts.length>1)return {ok:false,reason:'report_evidence_changed'};
  if(!batchReportRowsValid(db,{jobMap:new Map([[job.id,currentJob]]),itemMap:new Map([[item.id,currentItem]]),actualStages:[currentStage],expectedStages:new Map([[key,{spec}]]),snapshotRows:snapshots,artifactRows:artifacts}))return {ok:false,reason:'report_evidence_changed'};
  const inputHash=sha256(canonicalJson({dtoHash:snapshots[0].dto_hash,businessHash:snapshots[0].business_hash,format:spec.format,code:spec.code??null}));
  if(currentStage.status===STAGE_STATUS.SUCCEEDED&&inputHash!==currentStage.input_hash)return {ok:false,reason:'report_snapshot_changed'};
  if(currentStage.status===STAGE_STATUS.SUCCEEDED){const evidence=readSavedJson(currentStage.evidence_json);if(evidence.businessHash!==snapshots[0].business_hash||evidence.accountSetId!==currentItem.account_set_id)return {ok:false,reason:'report_evidence_changed'};for(const [column,key] of [['worker_thread_id','workerThreadId'],['render_started','renderStarted'],['render_finished','renderFinished']])if(evidence[key]!==undefined&&artifacts[0][column]!==evidence[key])return {ok:false,reason:'report_evidence_changed'};}
  if(snapshot&&!same(snapshots[0],snapshot,Object.keys(snapshot)))return {ok:false,reason:'report_snapshot_changed'};
  if(artifact&&!same(artifacts[0],artifact,Object.keys(artifact).filter(k=>!['status','updated_at'].includes(k))))return {ok:false,reason:'report_evidence_changed'};
  if(artifact&&artifacts[0].status!==artifact.status&&!(artifact.status==='publishing'&&currentStage.status===STAGE_STATUS.SUCCEEDED&&artifacts[0].status==='published'))return {ok:false,reason:'report_evidence_changed'};
  return {ok:true,job:currentJob,item:currentItem,stage:currentStage,snapshot:snapshots[0],artifact:artifacts[0]??null};
 }catch{return {ok:false,reason:'report_evidence_changed'};}
}

export function assertBatchRunnable(db,{jobId}={}) {
 assertRestoreWritable(db);
 if(readBatchVersion(db)!==3)FAIL('migration_requires_backup');
 // 受审计业务体内禁止 DDL/PRAGMA；已准入连接只重检固定当前行，
 // 不能改变 schema 或主数据库。
 const instance=hasActiveAuditExecution(db)?db.prepare('SELECT * FROM local_batch_database_instances WHERE is_active=1').get():readBatchInstance(db);
 if(!instance||instance.write_state!=='ready')FAIL('batch_not_ready');
 if(hasActiveAuditExecution(db)){const audit=db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').get();if(audit?.instance_id!==instance.audit_instance_id)FAIL('batch_instance_mismatch');}
 const jb=db.prepare('SELECT * FROM local_batch_job_bindings WHERE database_instance_id=?').all(instance.instance_id),ib=db.prepare('SELECT * FROM local_batch_input_bindings WHERE database_instance_id=?').all(instance.instance_id);
 for(const r of jb.filter(r=>jobId===undefined||r.job_id===jobId))if(r.output_state!=='bound')FAIL('batch_binding_disabled');
 for(const r of ib){const input=db.prepare('SELECT * FROM local_batch_inputs WHERE input_key=?').get(r.input_key);if(jobId!==undefined&&input.job_id!==jobId)continue;if(!['source','inline','saved_snapshot'].includes(r.mode)||(r.mode==='inline'&&input.source_path!==null))FAIL('batch_binding_disabled');}
 return instance;
}

/** 历史路径绝不作为执行回退。全部使用者共享这些解析器。 */
export function effectiveOutputRoot(db,job) {
 const instance=assertBatchRunnable(db,{jobId:job.id});
 const r=db.prepare('SELECT * FROM local_batch_job_bindings WHERE database_instance_id=? AND job_id=?').get(instance.instance_id,job.id);
 if(r?.output_state!=='bound')FAIL('batch_binding_disabled');
 const id=plainRestorePath(r.output_root,{directory:true});
 if(inspectRestoreControl(db).ok){const saved=readRestoreActivation(db,{databaseFile:readAuditDatabasePath(db)}).outputs.find(o=>o.jobId===job.id);if(saved&&(saved.root!==r.output_root||saved.identity.dev!==id.dev||saved.identity.ino!==id.ino))FAIL('batch_binding_changed');}
 return r.output_root;
}

/** 运行器可准备普通作业尚未创建的输出目录；已释放的恢复必须保持激活时核验的目录身份。 */
export function prepareExecutionOutputRoot(db,job) {
 const instance=assertBatchRunnable(db,{jobId:job.id}),r=db.prepare('SELECT * FROM local_batch_job_bindings WHERE database_instance_id=? AND job_id=?').get(instance.instance_id,job.id);
 if(!r||r.output_state!=='bound')FAIL('batch_binding_disabled');
 if(!existsSync(r.output_root)&&!inspectRestoreControl(db).ok){for(let p=dirname(r.output_root);;p=dirname(p)){if(existsSync(p)){plainRestorePath(p,{directory:true});break;}if(dirname(p)===p)FAIL('batch_binding_disabled');}mkdirSync(r.output_root,{recursive:true});}
 return effectiveOutputRoot(db,job);
}

export function effectiveInput(db,input) {
 const instance=assertBatchRunnable(db,{jobId:input.job_id});
 const r=db.prepare('SELECT * FROM local_batch_input_bindings WHERE database_instance_id=? AND input_key=?').get(instance.instance_id,input.input_key);
 if(!r||!['source','inline','saved_snapshot'].includes(r.mode))FAIL('batch_binding_disabled');
 const restored=inspectRestoreControl(db).ok;
 if(restored){const saved=readRestoreActivation(db,{databaseFile:readAuditDatabasePath(db)}).inputs.find(i=>i.inputKey===input.input_key);if(saved&&(saved.mode!==r.mode||saved.source!==r.source_path))FAIL('batch_binding_changed');if(saved?.identity){const id=plainRestorePath(r.source_path);if(saved.identity.dev!==id.dev||saved.identity.ino!==id.ino)FAIL('input_changed');}}
 return {...input,source_path:r.mode==='source'?r.source_path:null,bindingMode:r.mode,restored};
}

const batchQuarantine=new WeakSet();

function assertBatchConnection(db){assertRestoreWritable(db);if(!db||batchQuarantine.has(db))FAIL('batch_unavailable');if(db.isTransaction)FAIL('batch_transaction_conflict');if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)FAIL('batch_database_invalid');}

function batchFileIdentity(db,explicit) {
 const main=db.prepare('PRAGMA database_list').all().find(r=>r.name==='main');
 function plain(file){if(typeof file!=='string'||!file)FAIL('batch_database_invalid');const full=resolve(file);try{for(let p=full;;p=dirname(p)){const st=lstatSync(p);if(st.isSymbolicLink()||!sameCanonicalPath(realpathSync.native(p),p))FAIL('batch_database_invalid');if(dirname(p)===p)break;}const st=statSync(full,{bigint:true});if(!st.isFile()||st.nlink!==1n)FAIL('batch_database_invalid');return {path:full,dev:st.dev,ino:st.ino};}catch{FAIL('batch_database_invalid');}}
 const id=plain(main?.file),other=plain(explicit);if(!sameCanonicalPath(id.path,other.path)||id.dev!==other.dev||id.ino!==other.ino)FAIL('batch_backup_source_mismatch');return id;
}

const batchIdentityEqual=(a,b)=>sameCanonicalPath(a.path,b.path)&&a.dev===b.dev&&a.ino===b.ino;

/** 显式安装或升级已有数据库；持有写入保留锁期间由官方读取器生成快照。 */
export async function installBatchSchema(db,{dbPath,outDir}={}) {
 assertBatchConnection(db);if(!dbPath||!outDir)FAIL('batch_install_requires_verified_backup');const before=batchFileIdentity(db,dbPath);
 const LB=await import('./local-backup.mjs');LB.assertSupportedDatabaseConnection(db);
 let state=inspectBatchSchema(db);if(state.state!=='not_installed')assertBatchSchema(db);
 if(state.version===3)return {installed:false,from:3,to:3,activeInstanceId:readBatchInstance(db).instance_id};
 try {db.exec('BEGIN IMMEDIATE');}catch(e){if(db.isTransaction){batchQuarantine.add(db);FAIL('batch_commit_unknown');}FAIL('batch_admission_busy');}
 try {
  if(!batchIdentityEqual(before,batchFileIdentity(db,dbPath)))FAIL('batch_backup_source_mismatch');
  LB.assertSupportedDatabaseConnection(db);state=inspectBatchSchema(db);if(state.state!=='not_installed')assertBatchSchema(db);assertBatchMaintenance(db,state);
  const created=LB.createBackup({dbPath:before.path,outDir});if(!created.ok)FAIL('batch_backup_invalid');
  const verified=LB.verifyBackup({backupDir:created.backupDir});
  if(!verified.ok||verified.status!=='ok'||verified.summary.snapshotBytes!==created.backupMeta.snapshotBytes||verified.summary.snapshotSha256!==created.backupMeta.snapshotSha256||verified.manifest.source.file!==basename(before.path)||canonicalJson(verified.manifest)!==canonicalJson(created.manifest))FAIL('batch_backup_invalid');
  if(state.state==='not_installed')LB.assertInstallableComponentSet(verified.manifest,LOCAL_BATCH_COMPONENT);
  try{LB.assertBackupSourceConnection(db,verified.manifest);}catch{FAIL('batch_backup_source_mismatch');}
  if(!batchIdentityEqual(before,batchFileIdentity(db,dbPath)))FAIL('batch_backup_source_mismatch');
  if(state.state==='not_installed'){for(const sql of SCHEMA_STATEMENTS)db.exec(sql);db.prepare('INSERT INTO local_batch_component VALUES(?,?,?,?)').run(LOCAL_BATCH_COMPONENT,1,nowIso(),'LOCAL-07');}
  let activeInstanceId;
  if(state.version<2){for(const sql of V2_STATEMENTS)db.exec(sql);activeInstanceId=seedBatchInstance(db);}
  else activeInstanceId=readBatchInstance(db).instance_id;
  for(const sql of V3_STATEMENTS)db.exec(sql);
  db.exec('INSERT INTO local_batch_lock_epochs SELECT resource_key,fencing_token FROM local_batch_locks');
  db.prepare('UPDATE local_batch_component SET version=3 WHERE component=?').run(LOCAL_BATCH_COMPONENT);
  assertBatchSchema(db);if(!batchIdentityEqual(before,batchFileIdentity(db,dbPath)))FAIL('batch_backup_source_mismatch');
  db.exec('COMMIT');return {installed:true,from:state.version,to:3,activeInstanceId,backupDir:created.backupDir};
 }catch(e){try{if(!db.isTransaction)throw Error('unknown');db.exec('ROLLBACK');if(db.isTransaction)throw Error('unknown');}catch{batchQuarantine.add(db);FAIL('batch_commit_unknown');}throw batchError(String(e?.code??'').startsWith('batch_')?e.code:'batch_schema_install_failed');}
}

export { upgradeRestoreBatchSchema } from './local-backup.mjs';

/** 同步执行：严格 v3 校验，或仅凭真正的私有全新归属能力。 */
export function ensureBatchSchema(db,{receipt=null}={}) {
 assertRestoreWritable(db);
 if(receipt)assertFreshReceipt(receipt,db);
 const state=inspectBatchSchema(db);
 if(state.state!=='not_installed'){assertBatchSchema(db);if(state.version!==3)FAIL('migration_requires_backup',{},'Run install --data-dir <dir> --out-dir <new-backup-dir> first');if(receipt)releaseFreshClaim(receipt);return {created:false,version:3};}
 if(!receipt)FAIL('migration_requires_backup',{},'Run install --data-dir <dir> --out-dir <new-backup-dir> first');
 if(db.isTransaction)FAIL('batch_transaction_conflict');assertFreshReceipt(receipt,db);db.exec('BEGIN IMMEDIATE');
 try {for(const sql of [...SCHEMA_STATEMENTS,...V2_STATEMENTS,...V3_STATEMENTS])db.exec(sql);db.prepare('INSERT INTO local_batch_component VALUES(?,?,?,?)').run(LOCAL_BATCH_COMPONENT,3,nowIso(),'LOCAL-07');seedBatchInstance(db);assertBatchSchema(db);assertFreshReceipt(receipt,db);db.exec('COMMIT');}
 catch(e){try{if(!db.isTransaction)throw Error('unknown');db.exec('ROLLBACK');}catch{batchQuarantine.add(db);FAIL('batch_commit_unknown');}if(String(e?.code??'').startsWith('fresh_'))throw e;throw batchError('local_batch_schema_failed');}
 releaseFreshClaim(receipt);return {created:true,version:3};
}

/**
 * 严格校验 manifest（schemaVersion=1）。只做形状 / 白名单 / 类型 / 上限 / 期间 / ID 校验；
 * 不访问数据库、不读取 payload 文件内容（读取字节与指纹由调用方在同一份字节上完成）。
 */
export function validateManifest(raw) {
  return parseManifest(raw, false);
}

// ---------------------------------------------------------------- 任务 / 计划
/**
 * 创建（或幂等返回）一个 job 及其 items / stages。
 * @param {object} options
 * @param {import('node:sqlite').DatabaseSync} options.db
 * @param {object} options.manifest 已通过 validateManifest 的 manifest
 * @param {string} options.manifestHash 规范 manifest 的 SHA-256
 * @param {string} options.manifestJson 规范 manifest JSON（持久保存）
 * @param {string} options.outputDir 操作者显式指定的输出根目录
 * @param {Array} options.plans [{ itemKey, stages: [{ period, stageKey, order, inputHash, spec }] }]
 * @param {Array} options.inputs [{ itemKey, period, batchId, sourcePath, sourceHash, bytes(Buffer) }]
 */
export function createJob(db, { manifest, manifestHash, manifestJson, outputDir, plans, inputs }) {
 assertRestoreWritable(db);
  const instance=assertBatchRunnable(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    let job = db.prepare(`SELECT * FROM local_batch_jobs WHERE job_key=?`).get(manifest.jobKey);
    let created = false;
    if (!job) {
      const info = db.prepare(`INSERT INTO local_batch_jobs
          (job_key, manifest_hash, manifest_json, concurrency, output_dir, status, cancel_requested, created_at, updated_at)
          VALUES (?,?,?,?,?,?,0,?,?)`)
        .run(manifest.jobKey, manifestHash, manifestJson, manifest.concurrency, outputDir, JOB_STATUS.PENDING, nowIso(), nowIso());
      job = db.prepare(`SELECT * FROM local_batch_jobs WHERE id=?`).get(Number(info.lastInsertRowid));
      created = true;
    } else if (job.manifest_hash !== manifestHash) {
      FAIL("job_key_manifest_conflict", { jobKey: manifest.jobKey, jobId: job.id },
        "同一 jobKey 已用于不同内容的 manifest：拒绝覆盖，请使用新的 jobKey");
    } else if (job.output_dir !== outputDir) {
      FAIL("job_output_dir_conflict", { jobKey: manifest.jobKey, jobId: job.id },
        "同一 jobKey 已登记不同的输出根目录：请使用创建时的输出目录");
    }
    if (created) {
      const itemIds = new Map();
      for (const item of manifest.items) {
        const info = db.prepare(`INSERT INTO local_batch_items
            (job_id, item_key, enterprise_key, source_system, enterprise_name, account_set_id, account_set_source, status, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(job.id, item.itemKey, item.source.enterpriseKey, item.source.system, item.source.enterpriseName,
            item.accountSetId ?? null, item.accountSetId ? "manifest" : null, ITEM_STATUS.PENDING, nowIso(), nowIso());
        itemIds.set(item.itemKey, Number(info.lastInsertRowid));
      }
      for (const plan of plans) {
        const itemId = itemIds.get(plan.itemKey);
        if (!itemId) FAIL("job_plan_item_missing", { itemKey: plan.itemKey });
        for (const stage of plan.stages) {
          db.prepare(`INSERT INTO local_batch_stages
              (item_id, period, stage_key, stage_order, spec_json, status, attempt, input_hash, updated_at)
              VALUES (?,?,?,?,?,?,0,?,?)`)
            .run(itemId, stage.period, stage.stageKey, stage.order, canonicalJson(stage.spec), STAGE_STATUS.PENDING, stage.inputHash, nowIso());
        }
      }
      for (const input of inputs) {
        const itemId = itemIds.get(input.itemKey);
        if (!itemId) FAIL("job_plan_item_missing", { itemKey: input.itemKey });
        db.prepare(`INSERT INTO local_batch_inputs
            (input_key, job_id, item_id, period, batch_id, source_path, source_hash, bytes, content, created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(`${job.id}:${itemId}:${input.batchId}`, job.id, itemId, input.period, input.batchId,
            input.sourcePath ?? null, input.sourceHash, input.bytes.length, input.bytes, nowIso());
      }
    }
    if(created)for(const row of initialBatchBindings(db,instance.instance_id,nowIso(),job.id)) db.prepare(row.sql).run(...row.args);
    assertBatchRunnable(db,{jobId:job.id});
    db.exec("COMMIT");
    return { job, created };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 以回滚结果为准 */ }
    throw error;
  }
}

export function getJobByKey(db, jobKey) {
  return db.prepare(`SELECT * FROM local_batch_jobs WHERE job_key=?`).get(jobKey) || null;
}

export function getJob(db, jobId) {
  return db.prepare(`SELECT * FROM local_batch_jobs WHERE id=?`).get(jobId) || null;
}

export function listItems(db, jobId) {
  return db.prepare(`SELECT * FROM local_batch_items WHERE job_id=? ORDER BY id`).all(jobId);
}

export function getItem(db, itemId) {
  return db.prepare(`SELECT * FROM local_batch_items WHERE id=?`).get(itemId) || null;
}

export function setItemAccountSet(db, { itemId, accountSetId, source }) {
 assertRestoreWritable(db);
  db.prepare(`UPDATE local_batch_items SET account_set_id=?, account_set_source=?, updated_at=? WHERE id=?`)
    .run(accountSetId, source, nowIso(), itemId);
}

export function listStages(db, itemId) {
  return db.prepare(`SELECT * FROM local_batch_stages WHERE item_id=? ORDER BY period, stage_order, id`).all(itemId);
}

export function getStage(db, stageId) {
  return db.prepare(`SELECT * FROM local_batch_stages WHERE id=?`).get(stageId) || null;
}

export function listArtifacts(db, itemId) {
  return db.prepare(`SELECT * FROM local_batch_artifacts WHERE item_id=? ORDER BY period, stage_key, id`).all(itemId);
}

export function getArtifactByStage(db, { itemId, period, stageKey }) {
  return db.prepare(`SELECT * FROM local_batch_artifacts WHERE item_id=? AND period=? AND stage_key=? ORDER BY id DESC LIMIT 1`)
    .get(itemId, period, stageKey) || null;
}

export function getSnapshot(db, { itemId, period, kind }) {
  return db.prepare(`SELECT * FROM local_batch_snapshots WHERE item_id=? AND period=? AND kind=?`)
    .get(itemId, period, kind) || null;
}

export function saveSnapshot(db, { jobId, itemId, period, kind, dtoHash, businessHash, dtoJson, csvText, csvHash }) {
 assertRestoreWritable(db);
  // 任一格式已发布后，同一作业的重试只能复用该次快照。新账务数据用新作业发布。
  const saved = db.prepare(`INSERT INTO local_batch_snapshots
      (snapshot_key, job_id, item_id, period, kind, dto_hash, business_hash, dto_json, csv_text, csv_hash, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(snapshot_key) DO UPDATE SET
        dto_hash=excluded.dto_hash, business_hash=excluded.business_hash,
        dto_json=excluded.dto_json, csv_text=excluded.csv_text, csv_hash=excluded.csv_hash
      WHERE (local_batch_snapshots.dto_hash=excluded.dto_hash AND local_batch_snapshots.business_hash=excluded.business_hash
             AND local_batch_snapshots.csv_hash IS excluded.csv_hash)
         OR NOT EXISTS (SELECT 1 FROM local_batch_artifacts a WHERE a.job_id=excluded.job_id AND a.item_id=excluded.item_id
                        AND a.period=excluded.period AND a.kind=excluded.kind AND a.status='published')`)
    .run(`${jobId}:${itemId}:${period}:${kind}`, jobId, itemId, period, kind, dtoHash, businessHash, dtoJson, csvText ?? null, csvHash ?? null, nowIso());
  if (!saved.changes) FAIL('report_snapshot_changed', { publishedReportSnapshot: true });
}

export function getInput(db, { jobId, itemId, batchId }) {
  return db.prepare(`SELECT * FROM local_batch_inputs WHERE input_key=?`)
    .get(`${jobId}:${itemId}:${batchId}`) || null;
}

/**
 * 单条输入快照的源证据核验：再次读取原始文件字节并与登记指纹比较。
 * 返回 { ok, problem, sourceHash, currentHash }：problem ∈ input_missing / input_changed。
 * 已保存content自身的长度/hash始终校验；显式快照策略仅可豁免外部文件。
 */
export function checkInputEvidence(input,{allowSnapshotOnly=false,db}={}) {
  if (!input) return { ok: false, problem: "input_snapshot_missing", savedValid:false };
  if(db){try{input=effectiveInput(db,input);}catch{return {ok:false,problem:'input_changed',savedValid:false};}}
  const saved=input.content instanceof Uint8Array?Buffer.from(input.content):null;
  if(!saved||!Number.isSafeInteger(input.bytes)||input.bytes!==saved.length||sha256(saved)!==input.source_hash)return {ok:false,problem:'input_changed',external:false,savedValid:false,sourceHash:input.source_hash};
  if (!input.source_path||allowSnapshotOnly&&!input.restored) return { ok: true, problem: null, external: !!input.source_path, savedValid:true };
  let bytes = null;
  try { const id=plainRestorePath(input.source_path);bytes=readFileSync(input.source_path);const after=plainRestorePath(input.source_path);if(id.dev!==after.dev||id.ino!==after.ino)bytes=null; } catch { bytes = null; }
  if (!bytes) return { ok: false, problem: "input_missing", external: true, savedValid:!input.restored, sourceHash: input.source_hash };
  const currentHash = sha256(bytes);
  if (bytes.length!==input.bytes||currentHash !== input.source_hash) {
    return { ok: false, problem: "input_changed", external: true, savedValid:!input.restored, sourceHash: input.source_hash, currentHash };
  }
  return { ok: true, problem: null, external: true, sourceHash: input.source_hash, currentHash };
}

/** 某 job 全部输入快照的源证据核验（普通续跑 / 首次执行前的统一入口）。 */
export function verifyInputEvidence(db, { jobId }) {
  const rows = db.prepare(`SELECT * FROM local_batch_inputs WHERE job_id=? ORDER BY item_id, period, batch_id`).all(jobId);
  const problems = [];
  for (const row of rows) {
    const check = checkInputEvidence(row,{db});
    if (check.ok) continue;
    problems.push({
      itemId: row.item_id, period: row.period, batchId: row.batch_id,
      problem: check.problem, external: check.external === true,
    });
  }
  return { ok: problems.length === 0, checked: rows.length, problems };
}

// ---------------------------------------------------------------- 阶段状态
export function claimStage(db, { stageId, instance, token, inputHash }) {
 assertRestoreWritable(db);
  const previous=getStage(db,stageId);if(previous&&stageAuditNeedsReview(db,previous))FAIL('audit_operation_pending');
  const info = db.prepare(`UPDATE local_batch_stages
      SET status=?, attempt=attempt+1, owner_instance=?, fencing_token=?, input_hash=COALESCE(?, input_hash),
          error_code=NULL, error_message=NULL, started_at=?, updated_at=?
      WHERE id=? AND status=?
        AND (stage_key NOT GLOB 'report:*' OR NOT EXISTS (
          SELECT 1 FROM local_batch_jobs j JOIN local_batch_items i ON i.job_id=j.id
          WHERE i.id=local_batch_stages.item_id AND j.cancel_requested=1
        ))`)
    .run(STAGE_STATUS.RUNNING, instance, token, inputHash ?? null, nowIso(), nowIso(),
      stageId, STAGE_STATUS.PENDING);
  if (Number(info.changes) !== 1) return { claimed: false };
  const stage = getStage(db, stageId);
  return { claimed: true, attempt: stage.attempt, stage };
}

/**
 * 落阶段结果（CAS：status=running + owner + token + attempt 全中才生效）。
 * 调用方必须已在同一事务内执行过 fence 校验。
 */
export function writeStageResult(db, {
  stageId, instance, token, attempt, status, outcomeHash,
  evidence, errorCode, errorMessage,
}) {
 assertRestoreWritable(db);
  const info = db.prepare(`UPDATE local_batch_stages
      SET status=?, outcome_hash=?, evidence_json=?, error_code=?, error_message=?,
          finished_at=?, updated_at=?
      WHERE id=? AND status=? AND owner_instance=? AND fencing_token=? AND attempt=?`)
    .run(status, outcomeHash ?? null, canonicalJson(evidence ?? {}),
      errorCode ?? null, errorMessage ? String(errorMessage).slice(0, 500) : null,
      TERMINAL_OK.has(status) || status === STAGE_STATUS.FAILED || status === STAGE_STATUS.NEEDS_REVIEW || status === STAGE_STATUS.BLOCKED_DEPENDENCY ? nowIso() : null,
      nowIso(), stageId, STAGE_STATUS.RUNNING, instance, token, attempt);
  return Number(info.changes) === 1;
}

/**
 * 不经过 owner 的结果登记（用于接管已死 owner 后重置 / 取消等管理动作）。
 * evidence 可选：用于把「为什么停下」这类可审计原因写入阶段证据。
 */
export function resetStage(db, { stageId, status, errorCode, errorMessage, evidence }) {
 assertRestoreWritable(db);
  db.prepare(`UPDATE local_batch_stages
      SET status=?, error_code=?, error_message=?, evidence_json=COALESCE(?, evidence_json),
          owner_instance=NULL, fencing_token=NULL, updated_at=?
      WHERE id=?`)
    .run(status, errorCode ?? null, errorMessage ? String(errorMessage).slice(0, 500) : null,
      evidence === undefined ? null : canonicalJson(evidence), nowIso(), stageId);
}

/**
 * 在同一个 BEGIN IMMEDIATE 事务内执行「fence 校验 + 效果 + checkpoint」。
 * fn 内抛错时整体回滚（会计效果与 checkpoint 一起撤销）。
 */
export function withFencedTransaction(db, { resourceKey, instance, token }, fn) {
 assertRestoreWritable(db);
  if(hasActiveAuditExecution(db))return withAuditSavepoint(db,()=>{assertFence(db,{resourceKey,instance,token});const out=fn();assertFence(db,{resourceKey,instance,token});return out;});
  if(db.isTransaction)FAIL('audit_transaction_conflict');
  db.exec("BEGIN IMMEDIATE");
  try {
    assertFence(db, { resourceKey, instance, token });
    const out = fn();
    assertFence(db, { resourceKey, instance, token });
    assertWriteCommitFence(db);
    db.exec("COMMIT");
    return out;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 以回滚结果为准 */ }
    throw error;
  }
}

/** 只读事务（一致快照读，不写任何表）。 */
export function withReadSnapshot(db, fn) {
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 以回滚结果为准 */ }
    throw error;
  }
}

// ---------------------------------------------------------------- 状态汇总
const summarize = (stages) => {
  const counts = {};
  for (const stage of stages) counts[stage.status] = (counts[stage.status] || 0) + 1;
  return counts;
};

function statusFromCounts(counts) {
  if ((counts[STAGE_STATUS.RUNNING] || 0) > 0) return JOB_STATUS.RUNNING;
  if ((counts[STAGE_STATUS.NEEDS_REVIEW] || 0) > 0) return JOB_STATUS.NEEDS_REVIEW;
  if ((counts[STAGE_STATUS.BLOCKED_DEPENDENCY] || 0) > 0) return JOB_STATUS.NEEDS_REVIEW;
  if ((counts[STAGE_STATUS.FAILED] || 0) > 0) return JOB_STATUS.FAILED;
  if ((counts[STAGE_STATUS.PENDING] || 0) > 0) return JOB_STATUS.PENDING;
  if ((counts[STAGE_STATUS.CANCELLED] || 0) > 0 || (counts[STAGE_STATUS.CANCEL_REQUESTED] || 0) > 0) return JOB_STATUS.CANCELLED;
  if (Object.keys(counts).every((status) => TERMINAL_OK.has(status))) return JOB_STATUS.SUCCEEDED;
  return JOB_STATUS.PENDING;
}

/** 依据阶段真实状态刷新 item / job 状态与 error_code。 */
export function refreshStatuses(db, jobId) {
 assertRestoreWritable(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    const items = listItems(db, jobId);
    const job = getJob(db, jobId);
    const perJob = [];
    for (const item of items) {
      const stages = listStages(db, item.id);
      const counts = summarize(stages);
      const status = statusFromCounts(counts);
      const firstProblem = stages.find((stage) => [
        STAGE_STATUS.FAILED, STAGE_STATUS.NEEDS_REVIEW, STAGE_STATUS.BLOCKED_DEPENDENCY,
      ].includes(stage.status));
      db.prepare(`UPDATE local_batch_items SET status=?, error_code=?, updated_at=? WHERE id=?`)
        .run(status, firstProblem?.error_code ?? null, nowIso(), item.id);
      perJob.push({ status, counts });
    }
    const jobStatus = (() => {
      const statuses = perJob.map((entry) => entry.status);
      if (job.cancel_requested === 1 && !statuses.includes(JOB_STATUS.RUNNING)) {
        const anyCancelled = perJob.some((entry) => (entry.counts[STAGE_STATUS.CANCELLED] || 0) > 0);
        if (anyCancelled) return JOB_STATUS.CANCELLED;
      }
      if (statuses.includes(JOB_STATUS.RUNNING)) return JOB_STATUS.RUNNING;
      if (statuses.includes(JOB_STATUS.NEEDS_REVIEW)) return JOB_STATUS.NEEDS_REVIEW;
      if (statuses.includes(JOB_STATUS.FAILED)) return JOB_STATUS.FAILED;
      if (statuses.includes(JOB_STATUS.PENDING)) return JOB_STATUS.PENDING;
      if (statuses.every((status) => status === JOB_STATUS.SUCCEEDED)) return JOB_STATUS.SUCCEEDED;
      if (statuses.every((status) => status === JOB_STATUS.SUCCEEDED || status === JOB_STATUS.CANCELLED)) return JOB_STATUS.CANCELLED;
      return JOB_STATUS.NEEDS_REVIEW;
    })();
    db.prepare(`UPDATE local_batch_jobs SET status=?, updated_at=? WHERE id=?`).run(jobStatus, nowIso(), jobId);
    db.exec("COMMIT");
    return jobStatus;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 以回滚结果为准 */ }
    throw error;
  }
}

/** 只读状态报告（供 CLI status 使用；不写任何表）。 */export function readJobStatus(db, jobKey) {
  const job = getJobByKey(db, jobKey);
  if (!job) FAIL("job_not_found", { jobKey });
  const items = listItems(db, job.id).map((item) => {
    const stages = listStages(db, item.id).map((stage) => ({
      period: stage.period,
      stageKey: stage.stage_key,
      status: stage.status,
      attempt: stage.attempt,
      inputHash: stage.input_hash,
      outcomeHash: stage.outcome_hash,
      errorCode: stage.error_code,
      evidence: safeJson(stage.evidence_json),
      ownerInstance: stage.owner_instance,
      fencingToken: stage.fencing_token,
      startedAt: stage.started_at,
      finishedAt: stage.finished_at,
    }));
    return {
      itemKey: item.item_key,
      enterpriseKey: item.enterprise_key,
      accountSetId: item.account_set_id,
      status: item.status,
      errorCode: item.error_code,
      stages,
      artifacts: listArtifacts(db, item.id).map((artifact) => ({
        artifactKey: artifact.artifact_key,
        period: artifact.period,
        stageKey: artifact.stage_key,
        kind: artifact.kind,
        format: artifact.format,
        status: artifact.status,
        bytes: artifact.bytes,
        bytesHash: artifact.bytes_hash,
        relativePath: artifact.relative_path,
        workerThreadId: artifact.worker_thread_id,
        renderStarted: artifact.render_started,
        renderFinished: artifact.render_finished,
      })),
    };
  });
  return {
    jobKey: job.job_key,
    jobId: job.id,
    status: job.status,
    concurrency: job.concurrency,
    outputDir: job.output_dir,
    cancelRequested: job.cancel_requested === 1,
    manifestHash: job.manifest_hash,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    items,
  };
}

export function safeJson(text) {
  try { return JSON.parse(text || "{}") ?? {}; } catch { return {}; }
}

// ---------------------------------------------------------------- manifest 文件 + 阶段计划
/**
 * 读取 manifest 文件：一次取得字节，hash 与 JSON 解析使用**同一份字节**。
 * 本文件不打开数据库，因此 CLI 可以在任何库操作之前完成 manifest 形状校验。
 */
export function readManifestFile(manifestPath) {
  const absolute = resolve(manifestPath);
  if (!existsSync(absolute)) FAIL("manifest_not_found", { manifestPath });
  const stat = statSync(absolute);
  if (!stat.isFile()) FAIL("manifest_not_file", { manifestPath });
  if (stat.size === 0) FAIL("manifest_empty", { manifestPath });
  if (stat.size > MANIFEST_LIMITS.manifestBytes) FAIL("manifest_too_large", { bytes: stat.size });
  const bytes = readFileSync(absolute);
  if (bytes.length !== stat.size) FAIL("manifest_read_incomplete", {});
  let parsed;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { FAIL("manifest_invalid_json", {}); }
  return { path: absolute, dir: dirname(absolute), bytes, hash: sha256(bytes), manifest: parsed };
}

/**
 * 把已校验的 manifest 展开为 items / stages / 输入快照（纯函数，不写库）。
 * 阶段顺序固定：import(s) → post → depreciation → carryforward → period-check → close → reports。
 */
export function buildPlan(options) {
  return buildManifestPlan(options, false);
}

/** 锁表快照（只读，供测试与诊断；不含绝对路径）。 */
export function listLocks(db) {
  return db.prepare(`SELECT * FROM local_batch_locks ORDER BY resource_key`).all();
}

/** 为新进程生成实例标识：随机 ID + PID 存活证据（不含主机名 / 路径）。 */
export function newInstanceId(pid = process.pid) {
  return `runner-${pid}-${randomUUID().slice(0, 8)}`;
}

// 保留已迁出的任务阶段供只读查询，任何阶段推进交由旧版维护仓库。
export function assertDirectBatchJob(db, job) {
  const archivedStage = db.prepare(`SELECT 1 FROM local_batch_stages AS stage
    JOIN local_batch_items AS item ON item.id=stage.item_id
    WHERE item.job_id=? AND stage.stage_key GLOB 'harness:*' LIMIT 1`).get(job.id);
  if (archivedStage) FAIL('legacy_harness_repository_required', {jobKey: job.job_key});
}

// ---------------------------------------------------------------- 取消 / 重试
/**
 * 请求取消：只登记用户意图。正在执行（running）的阶段不会被伪报 cancelled，
 * 由持有 job 锁的执行者在阶段边界确认；无执行者时可由本命令直接确认。
 */
export function requestCancel(db, jobKey, { pid = process.pid, instance = newInstanceId(pid) } = {}) {
 assertRestoreWritable(db);
  assertBatchRunnable(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    const job = getJobByKey(db, jobKey);
    if (!job) FAIL("job_not_found", { jobKey });
    assertDirectBatchJob(db, job);
    const jobLock = db.prepare(`SELECT * FROM local_batch_locks WHERE resource_key=?`).get(`job:${job.id}`);
    const ownerMayBeRunning = !!jobLock && isProcessAlive(Number(jobLock.pid)) !== false;
    const ownerActive = ownerMayBeRunning && jobLock.lease_expires_at > nowIso();
    // 取消针对整个作业。任一企业的当期报表正在生成，都不能因另一家仍有待办而截断。
    const work = db.prepare(`WITH periods AS (
      SELECT
        count(*) FILTER (WHERE s.stage_key NOT GLOB 'report:*' AND s.status IN ('pending','running')) AS accounting,
        count(*) FILTER (WHERE s.stage_key GLOB 'report:*') AS reports,
        count(*) FILTER (WHERE s.stage_key GLOB 'report:*' AND s.status='running') AS rendering,
        count(*) FILTER (WHERE s.stage_key GLOB 'report:*' AND s.attempt>0) AS attempted,
        count(*) FILTER (WHERE s.stage_key GLOB 'report:*' AND s.status='pending') AS waiting
      FROM local_batch_stages s JOIN local_batch_items i ON i.id=s.item_id
      WHERE i.job_id=? GROUP BY s.item_id,s.period
    ) SELECT sum(accounting) AS accounting, sum(reports) AS reports,
        max(rendering > 0 OR (attempted > 0 AND waiting > 0)) AS generating FROM periods`).get(job.id);
    if (!job.cancel_requested && ((ownerMayBeRunning && work.generating) || (work.reports > 0 && work.accounting === 0))) {
      FAIL("report_generation_not_cancellable", { jobKey }, "本作业的报表生成阶段不支持取消，整套生成后可回退。");
    }
    db.prepare(`UPDATE local_batch_jobs SET cancel_requested=1, updated_at=? WHERE id=?`).run(nowIso(), job.id);
    let confirmed = 0;
    let running = 0;
    if (!ownerActive) {
      const items = listItems(db, job.id);
      for (const item of items) {
        for (const stage of listStages(db, item.id)) {
          if (stage.status === STAGE_STATUS.PENDING) {
            resetStage(db, { stageId: stage.id, status: STAGE_STATUS.CANCELLED, errorCode: "cancelled_by_operator" });
            confirmed += 1;
          } else if (stage.status === STAGE_STATUS.RUNNING) running += 1;
        }
      }
      if (jobLock && isProcessAlive(Number(jobLock.pid)) === false) {
        db.prepare(`DELETE FROM local_batch_locks WHERE resource_key=?`).run(`job:${job.id}`);
      }
    }
    db.exec("COMMIT");
    const status = refreshStatuses(db, job.id);
    return {
      jobKey, jobId: job.id, status, cancelRequested: true,
      confirmedStages: confirmed, ownerActive, runningStages: running,
      detail: ownerActive
        ? "已登记取消请求：执行者仍在运行，将在当前阶段结束后停止后续阶段（不伪报 cancelled）"
        : "已登记取消请求并确认未开始的阶段为 cancelled；已提交的会计动作不倒撤",
    };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 以回滚结果为准 */ }
    throw error;
  }
}

/**
 * 显式 retry：只把选定的 failed / needs_review / blocked_dependency / cancelled 未完成阶段重开为
 * pending。succeeded / not_applicable 一律不动（不重跑已成功副作用）。
 * 同时核验输入指纹（manifest + 原始资料快照），变化则给 input_changed。
 */
export function resetStagesForRetry(db, { jobKey, itemKey = null, period = null, stageKey = null, allowSnapshotOnly = false }) {
 assertRestoreWritable(db);
  assertBatchRunnable(db);
  const job = getJobByKey(db, jobKey);
  if (!job) FAIL("job_not_found", { jobKey });
  assertDirectBatchJob(db, job);
  const manifest = safeJson(job.manifest_json);
  const items = listItems(db, job.id).filter((item) => !itemKey || item.item_key === itemKey);
  if (itemKey && !items.length) FAIL("job_item_not_found", { jobKey, itemKey });
  if (job.cancel_requested === 1) {
    db.prepare(`UPDATE local_batch_jobs SET cancel_requested=0, updated_at=? WHERE id=?`).run(nowIso(), job.id);
  }
  const reopened = [];
  const skipped = [];
  const inputNotes = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of items) {
      const itemManifest = manifest.items.find((entry) => entry.itemKey === item.item_key) || {};
      const stages = listStages(db, item.id).filter((stage) => (
        (!period || stage.period === period) && (!stageKey || stage.stage_key === stageKey)
      ));
      for (const stage of stages) {
        // 恢复后中断的财务尝试不具备重试权限；
        // 只有业务证据能解决其状态，新操作不能作为证明。
        if((stage.error_code==='restore_financial_unknown'||String(stage.error_code).startsWith('restore_report_'))){
          skipped.push({itemKey:item.item_key,period:stage.period,stageKey:stage.stage_key,status:STAGE_STATUS.NEEDS_REVIEW});continue;
        }
        const unresolved=stageAuditNeedsReview(db,stage);
        if(unresolved){resetStage(db,{stageId:stage.id,status:STAGE_STATUS.NEEDS_REVIEW,errorCode:'audit_operation_pending'});skipped.push({itemKey:item.item_key,period:stage.period,stageKey:stage.stage_key,status:STAGE_STATUS.NEEDS_REVIEW});continue;}
        if (TERMINAL_OK.has(stage.status) || stage.status === STAGE_STATUS.RUNNING) {
          skipped.push({ itemKey: item.item_key, period: stage.period, stageKey: stage.stage_key, status: stage.status });
          continue;
        }
        const spec = safeJson(stage.spec_json);
        if (stage.stage_key.startsWith(`${STAGE_KEYS.IMPORT}:`)) {
          const batchId = spec.batchId;
          const input = getInput(db, { jobId: job.id, itemId: item.id, batchId });
          if (!input) {
            inputNotes.push({ itemKey: item.item_key, batchId, problem: "snapshot_missing" });
            resetStage(db, { stageId: stage.id, status: STAGE_STATUS.NEEDS_REVIEW, errorCode: "input_snapshot_missing" });
            continue;
          }
          const boundCheck=checkInputEvidence(input,{db,allowSnapshotOnly});
          if(!boundCheck.ok){inputNotes.push({itemKey:item.item_key,batchId,problem:boundCheck.problem});resetStage(db,{stageId:stage.id,status:STAGE_STATUS.NEEDS_REVIEW,errorCode:boundCheck.problem});continue;}

        }
        resetStage(db, { stageId: stage.id, status: STAGE_STATUS.PENDING });
        reopened.push({ itemKey: item.item_key, period: stage.period, stageKey: stage.stage_key });
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 以回滚结果为准 */ }
    throw error;
  }
  const status = refreshStatuses(db, job.id);
  return { jobKey, jobId: job.id, status, reopened, skipped, inputNotes, manifestItems: manifest.items.length };
}

function readFileBytes(path) {
  try {
    // 只在 retry 校验时读取源文件；读取失败按「缺失 / 不可读」处理，不静默换文件。
    return readFileSync(path);
  } catch { return null; }
}

// ---------------------------------------------------------------- 明细：供 actions / runner 使用
export function listPendingStages(db, itemId) {
  return db.prepare(`SELECT * FROM local_batch_stages WHERE item_id=? AND status=? ORDER BY period, stage_order, id`)
    .all(itemId, STAGE_STATUS.PENDING);
}

export function listStagesByStatus(db, jobId, statuses) {
  const placeholders = statuses.map(() => "?").join(",");
  return db.prepare(`SELECT s.*, i.job_id AS job_id, i.item_key AS item_key, i.enterprise_key AS enterprise_key,
                            i.account_set_id AS account_set_id
                       FROM local_batch_stages s JOIN local_batch_items i ON i.id = s.item_id
                      WHERE i.job_id=? AND s.status IN (${placeholders})
                      ORDER BY i.id, s.period, s.stage_order, s.id`).all(jobId, ...statuses);
}

export function markItemNeedsReview(db, { itemId, stageId, status, errorCode, errorMessage, evidence }) {
 assertRestoreWritable(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (stageId) {
      db.prepare(`UPDATE local_batch_stages SET status=?, error_code=?, error_message=?, evidence_json=?, updated_at=?
          WHERE id=?`).run(status, errorCode ?? null, errorMessage ? String(errorMessage).slice(0, 500) : null,
        canonicalJson(evidence ?? {}), nowIso(), stageId);
    }
    db.prepare(`UPDATE local_batch_items SET status=?, error_code=?, updated_at=? WHERE id=?`)
      .run(status === STAGE_STATUS.CANCELLED ? ITEM_STATUS.CANCELLED : ITEM_STATUS.NEEDS_REVIEW, errorCode ?? null, nowIso(), itemId);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 以回滚结果为准 */ }
    throw error;
  }
}

export { DatabaseSync };

// 持久化 stage/attempt 元组就是审计关联，不另造 schema 字段。
export function stageAuditOperationId(stage){return `stage:${stage.id}:${stage.attempt}`;}

export function stageAuditNeedsReview(db,stage){
 if(!stage.attempt)return false;
 const present=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='audit_operations'").get();if(!present)return false;
 const row=db.prepare("SELECT state FROM audit_operations WHERE (operation_id=? OR operation_id LIKE ?) AND attempt=1 AND state='pending' LIMIT 1").get(stageAuditOperationId(stage),stageAuditOperationId(stage)+'.%');
 return row?.state==='pending';
}

export function assertClaimedStage(db,{stageId,instance,token,attempt}) {
 const row=db.prepare('SELECT status,owner_instance,fencing_token,attempt FROM local_batch_stages WHERE id=?').get(stageId);
 if(!row||row.status!==STAGE_STATUS.RUNNING||row.owner_instance!==instance||row.fencing_token!==token||row.attempt!==attempt)FAIL('fence_lost');
}

function seedBatchInstance(db){
 const {id,auditId,at}=initialBatchInstance(db);
 db.prepare(initialInstanceSql).run(id,auditId,at);
 for(const row of initialBatchBindings(db,id,at)) db.prepare(row.sql).run(...row.args);
 return id;
}
