// 批量组件结构、版本及已保存计划的校验。

import { createHash } from 'node:crypto';
import { resolve, isAbsolute, sep } from 'node:path';
import { sqlReferencesNamespace, inspectAuditSchema } from './local-audit-schema.mjs';
import { DatabaseSync } from 'node:sqlite';
import { realpathSync, statSync, readFileSync } from 'node:fs';

export const LOCAL_BATCH_COMPONENT = "local-batch";

export const LOCAL_BATCH_V1_TABLES = [
  "local_batch_component",
  "local_batch_jobs",
  "local_batch_items",
  "local_batch_stages",
  "local_batch_locks",
  "local_batch_artifacts",
  "local_batch_snapshots",
  "local_batch_inputs",
];

export const LOCAL_BATCH_V2_TABLES = [...LOCAL_BATCH_V1_TABLES, 'local_batch_database_instances', 'local_batch_job_bindings', 'local_batch_input_bindings'];

export const LOCAL_BATCH_TABLES = [...LOCAL_BATCH_V2_TABLES, 'local_batch_lock_epochs'];

export const STAGE_STATUS = Object.freeze({
  PENDING: "pending",
  RUNNING: "running",
  SUCCEEDED: "succeeded",
  NOT_APPLICABLE: "not_applicable",
  FAILED: "failed",
  NEEDS_REVIEW: "needs_review",
  BLOCKED_DEPENDENCY: "blocked_dependency",
  CANCEL_REQUESTED: "cancel_requested",
  CANCELLED: "cancelled",
});

export const JOB_STATUS = Object.freeze({
  PENDING: "pending",
  RUNNING: "running",
  SUCCEEDED: "succeeded",
  NEEDS_REVIEW: "needs_review",
  FAILED: "failed",
  CANCELLED: "cancelled",
});

export const ITEM_STATUS = JOB_STATUS;

export const REPORT_KINDS = ["balance-sheet", "income-statement", "cash-flow-statement", "trial-balance", "ledger"];

export const REPORT_FORMATS = ["csv", "xlsx", "pdf"];

export const STAGE_KEYS = Object.freeze({
  IMPORT: "import",
  POST: "post",
  DEPRECIATION: "depreciation",
  CARRYFORWARD: "carryforward",
  PERIOD_CHECK: "period-check",
  CLOSE: "close",
  REPORT: "report",
});

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export function batchError(code, details = {}, message) {
  const error = new Error(message || code);
  error.code = code;
  error.details = details;
  return error;
}

/** 稳定 JSON：对象键排序，用于 manifest / 输入的确定性指纹（不用于对外输出）。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

const isPlainObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);

export const FAIL = (code, details = {}, message) => {
  throw batchError(code, details, message);
};

/** Windows 路径比较：realpath 可能改变盘符 / 大小写；NTFS 默认大小写不敏感。 */
export function sameCanonicalPath(left, right) {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function readBatchVersion(db) {
  const has = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(LOCAL_BATCH_TABLES[0]);
  if (!has) return null;
  const row = db.prepare(`SELECT version FROM local_batch_component WHERE component=?`).get(LOCAL_BATCH_COMPONENT);
  return row ? Number(row.version) : 0;
}

export const SCHEMA_STATEMENTS = Object.freeze([
  `CREATE TABLE IF NOT EXISTS local_batch_component (
     component TEXT PRIMARY KEY,
     version INTEGER NOT NULL,
     updated_at TEXT NOT NULL,
     note TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS local_batch_jobs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     job_key TEXT NOT NULL UNIQUE,
     manifest_hash TEXT NOT NULL,
     manifest_json TEXT NOT NULL,
     concurrency INTEGER NOT NULL,
     output_dir TEXT NOT NULL,
     status TEXT NOT NULL,
     cancel_requested INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS local_batch_items (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     job_id INTEGER NOT NULL REFERENCES local_batch_jobs(id) ON DELETE CASCADE,
     item_key TEXT NOT NULL,
     enterprise_key TEXT NOT NULL,
     source_system TEXT NOT NULL,
     enterprise_name TEXT NOT NULL DEFAULT '',
     account_set_id INTEGER,
     account_set_source TEXT,
     status TEXT NOT NULL,
     error_code TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (job_id, item_key),
     UNIQUE (job_id, enterprise_key)
   )`,
  `CREATE TABLE IF NOT EXISTS local_batch_stages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     item_id INTEGER NOT NULL REFERENCES local_batch_items(id) ON DELETE CASCADE,
     period TEXT NOT NULL,
     stage_key TEXT NOT NULL,
     stage_order INTEGER NOT NULL,
     spec_json TEXT NOT NULL,
     status TEXT NOT NULL,
     attempt INTEGER NOT NULL DEFAULT 0,
     input_hash TEXT,
     outcome_hash TEXT,
     evidence_json TEXT NOT NULL DEFAULT '{}',
     error_code TEXT,
     error_message TEXT,
     owner_instance TEXT,
     fencing_token INTEGER,
     started_at TEXT,
     finished_at TEXT,
     updated_at TEXT NOT NULL,
     UNIQUE (item_id, period, stage_key)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_local_batch_stages_item ON local_batch_stages(item_id, period, stage_order)`,
  `CREATE TABLE IF NOT EXISTS local_batch_locks (
     resource_key TEXT PRIMARY KEY,
     owner_instance TEXT NOT NULL,
     fencing_token INTEGER NOT NULL,
     pid INTEGER,
     acquired_at TEXT NOT NULL,
     heartbeat_at TEXT NOT NULL,
     lease_expires_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS local_batch_artifacts (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     artifact_key TEXT NOT NULL UNIQUE,
     job_id INTEGER NOT NULL REFERENCES local_batch_jobs(id) ON DELETE CASCADE,
     item_id INTEGER NOT NULL REFERENCES local_batch_items(id) ON DELETE CASCADE,
     period TEXT NOT NULL,
     stage_key TEXT NOT NULL,
     kind TEXT NOT NULL,
     format TEXT NOT NULL,
     account_code TEXT,
     snapshot_hash TEXT NOT NULL,
     bytes_hash TEXT NOT NULL,
     bytes INTEGER NOT NULL,
     mime TEXT NOT NULL,
     relative_path TEXT NOT NULL,
     status TEXT NOT NULL,
     attempt INTEGER NOT NULL,
     worker_thread_id INTEGER,
     render_started REAL,
     render_finished REAL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_local_batch_artifacts_item ON local_batch_artifacts(item_id, period)`,
  `CREATE TABLE IF NOT EXISTS local_batch_snapshots (
     snapshot_key TEXT PRIMARY KEY,
     job_id INTEGER NOT NULL REFERENCES local_batch_jobs(id) ON DELETE CASCADE,
     item_id INTEGER NOT NULL REFERENCES local_batch_items(id) ON DELETE CASCADE,
     period TEXT NOT NULL,
     kind TEXT NOT NULL,
     dto_hash TEXT NOT NULL,
     business_hash TEXT NOT NULL,
     dto_json TEXT NOT NULL,
     csv_text TEXT,
     csv_hash TEXT,
     created_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS local_batch_inputs (
     input_key TEXT PRIMARY KEY,
     job_id INTEGER NOT NULL REFERENCES local_batch_jobs(id) ON DELETE CASCADE,
     item_id INTEGER NOT NULL REFERENCES local_batch_items(id) ON DELETE CASCADE,
     period TEXT NOT NULL,
     batch_id TEXT NOT NULL,
     source_path TEXT,
     source_hash TEXT NOT NULL,
     bytes INTEGER NOT NULL,
     content BLOB NOT NULL,
     created_at TEXT NOT NULL
   )`,
]);

export const V2_STATEMENTS = Object.freeze([
 `CREATE TABLE local_batch_database_instances (
 instance_id TEXT PRIMARY KEY,
 parent_instance_id TEXT REFERENCES local_batch_database_instances(instance_id) ON DELETE RESTRICT,
 audit_instance_id TEXT UNIQUE,
 is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
 created_at TEXT NOT NULL,
 origin TEXT NOT NULL CHECK(origin IN ('initial','restore-new')),
 write_state TEXT NOT NULL CHECK(write_state IN ('ready','restore_pending')),
 restore_operation_id TEXT,
 source_backup_digest TEXT,
 CHECK(parent_instance_id IS NULL OR parent_instance_id<>instance_id),
 CHECK((origin='initial' AND parent_instance_id IS NULL AND restore_operation_id IS NULL AND source_backup_digest IS NULL AND write_state='ready') OR
       (origin='restore-new' AND parent_instance_id IS NOT NULL AND restore_operation_id IS NOT NULL AND source_backup_digest IS NOT NULL))
 )`,
 `CREATE UNIQUE INDEX idx_local_batch_instances_active ON local_batch_database_instances(is_active) WHERE is_active=1`,
 `CREATE TABLE local_batch_job_bindings (
 database_instance_id TEXT NOT NULL REFERENCES local_batch_database_instances(instance_id) ON DELETE RESTRICT,
 job_id INTEGER NOT NULL REFERENCES local_batch_jobs(id) ON DELETE CASCADE,
 output_state TEXT NOT NULL CHECK(output_state IN ('bound','disabled')),
 output_root TEXT,
 bound_at TEXT NOT NULL,
 PRIMARY KEY(database_instance_id,job_id),
 CHECK((output_state='bound' AND output_root IS NOT NULL) OR (output_state='disabled' AND output_root IS NULL))
 )`,
 `CREATE TABLE local_batch_input_bindings (
 database_instance_id TEXT NOT NULL REFERENCES local_batch_database_instances(instance_id) ON DELETE RESTRICT,
 input_key TEXT NOT NULL REFERENCES local_batch_inputs(input_key) ON DELETE CASCADE,
 mode TEXT NOT NULL CHECK(mode IN ('source','inline','saved_snapshot','disabled')),
 source_path TEXT,
 bound_at TEXT NOT NULL,
 PRIMARY KEY(database_instance_id,input_key),
 CHECK((mode='source' AND source_path IS NOT NULL) OR (mode<>'source' AND source_path IS NULL))
 )`,
]);

export const V3_STATEMENTS = Object.freeze([`CREATE TABLE local_batch_lock_epochs (
 resource_key TEXT PRIMARY KEY,
 last_token INTEGER NOT NULL CHECK(last_token>=1)
 )`]);

const batchTables = version => version===1 ? LOCAL_BATCH_V1_TABLES : version===2 ? LOCAL_BATCH_V2_TABLES : LOCAL_BATCH_TABLES;

const normalizeBatchSql = sql => sql===null?null:sql.replace(/\bIF\s+NOT\s+EXISTS\b/gi,'').replace(/\s+/g,' ').trim();

export function batchSchemaFacts(db, version) {
 const tables=batchTables(version);
 const objects=db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all()
  .filter(r=>tables.includes(r.tbl_name.toLowerCase())||r.name.toLowerCase().startsWith('local_batch_')||r.name.toLowerCase().startsWith('idx_local_batch_')||sqlReferencesNamespace(r.sql,'local_batch_'))
  .map(r=>({...r,sql:normalizeBatchSql(r.sql)}));
 return {version,objects,tables:tables.map(table=>({table,
  columns:db.prepare('SELECT * FROM pragma_table_xinfo(?) ORDER BY cid').all(table),
  attributes:db.prepare("SELECT type,ncol,wr,strict FROM pragma_table_list WHERE schema='main' AND name=?").get(table)??null,
  indexes:db.prepare('SELECT * FROM pragma_index_list(?) ORDER BY name').all(table).map(i=>({...i,keys:db.prepare('SELECT * FROM pragma_index_xinfo(?) ORDER BY seqno').all(i.name)})),
  foreignKeys:db.prepare('SELECT * FROM pragma_foreign_key_list(?) ORDER BY id,seq').all(table),
 }))};
}

const batchContracts=new Map();

export function batchComponentContract(version) {
 if(![1,2,3].includes(version))FAIL('batch_schema_future_version');
 if(!batchContracts.has(version)) {
  const ref=new DatabaseSync(':memory:');
  try {for(const sql of SCHEMA_STATEMENTS)ref.exec(sql);if(version>=2)for(const sql of V2_STATEMENTS)ref.exec(sql);if(version===3)for(const sql of V3_STATEMENTS)ref.exec(sql);
   batchContracts.set(version,canonicalJson(batchSchemaFacts(ref,version)));
  }finally{ref.close();}
 }
 return {name:LOCAL_BATCH_COMPONENT,version,tables:[...batchTables(version)],facts:JSON.parse(batchContracts.get(version))};
}

const batchIso=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&!Number.isNaN(Date.parse(v))&&new Date(v).toISOString()===v;

const batchDigest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);

const batchUuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);

export const batchTech=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);

export const positive=v=>Number.isSafeInteger(v)&&v>0;

export function validResourceKey(v) {
 if(typeof v!=='string')return false;
 if(/^(?:job|account-set):[1-9][0-9]*$/.test(v))return positive(Number(v.slice(v.indexOf(':')+1)));
 if(!v.startsWith('book:'))return false;const key=v.slice(5);return key.length>0&&key.length<=128&&!/[\u0000-\u001f\u007f]/.test(key)&&key.normalize('NFKC').trim()===key;
}

const batchPath=v=>typeof v==='string'&&v.length>0&&!/[\u0000-\u001f\u007f]/.test(v)&&sameCanonicalPath(v,resolve(v))&&/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(v);

export function readSavedJson(text) {
 const value=JSON.parse(text);
 // 批处理已有规范序列化器有意支持有限货币小数。
 if(canonicalJson(value)!==text)FAIL('batch_content_invalid');return value;
}

/** 仅检查已保存行的协议，不读取历史来源或输出路径。 */
function batchArtifactPath(jobKey,itemKey,period,spec) {
 const segment=(value,max)=>{
  const text=String(value??'');
  const cleaned=text.replace(/[^A-Za-z0-9._-]/g,'_').replace(/^\.+/,'_').slice(0,max)||'x';
  return /^[A-Za-z0-9._-]+$/.test(text)&&text.length<=max?cleaned:cleaned+'-'+sha256(text).slice(0,8);
 };
 const filename=spec.kind+(spec.code?'-'+segment(spec.code,32):'')+'-'+period+'.'+spec.format;
 return segment(jobKey,60)+'/'+segment(itemKey,60)+'/'+period+'/'+filename;
}

export function batchReportRowsValid(db,{jobMap,itemMap,actualStages,expectedStages,snapshotRows,artifactRows}) {
 const stages=new Map(actualStages.map(r=>[r.item_id+':'+r.period+':'+r.stage_key,r]));
 const reportPlans=new Map();
 for(const stage of actualStages)if(stage.stage_key.startsWith('report:')) {
  const spec=expectedStages.get(stage.item_id+':'+stage.period+':'+stage.stage_key).spec;
  reportPlans.set(stage.item_id+':'+stage.period+':'+spec.kind,true);
 }
 const snapshots=new Map();
 for(const r of snapshotRows??db.prepare('SELECT * FROM local_batch_snapshots').all()) {
  const item=itemMap.get(r.item_id);
  if(!item||item.job_id!==r.job_id||!REPORT_KINDS.includes(r.kind)||!PERIOD_RE.test(r.period)
    ||!reportPlans.has(r.item_id+':'+r.period+':'+r.kind)
    ||r.snapshot_key!==r.job_id+':'+r.item_id+':'+r.period+':'+r.kind
    ||typeof r.dto_json!=='string'||!batchDigest(r.dto_hash)||sha256(r.dto_json)!==r.dto_hash
    ||!batchDigest(r.business_hash)||!batchIso(r.created_at))return false;
  const dto=JSON.parse(r.dto_json);
  if(!isPlainObject(dto)||JSON.stringify(dto)!==r.dto_json)return false;
  if((dto.kind!==undefined&&dto.kind!==r.kind)||(dto.period!==undefined&&dto.period!==r.period))return false;
  if(r.csv_text===null?r.csv_hash!==null:typeof r.csv_text!=='string'||!batchDigest(r.csv_hash)||sha256(r.csv_text)!==r.csv_hash)return false;
  snapshots.set(r.snapshot_key,r);
 }
 const artifacts=new Map();
 const mimes={csv:'text/csv; charset=utf-8',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pdf:'application/pdf'};
 for(const r of artifactRows??db.prepare('SELECT * FROM local_batch_artifacts').all()) {
  artifacts.set(r.item_id+':'+r.period+':'+r.stage_key,r);
  const item=itemMap.get(r.item_id),job=jobMap.get(r.job_id);
  const stage=stages.get(r.item_id+':'+r.period+':'+r.stage_key);
  if(!positive(r.id)||!item||item.job_id!==r.job_id||!job||!stage||!stage.stage_key.startsWith('report:'))return false;
  const spec=expectedStages.get(r.item_id+':'+r.period+':'+r.stage_key).spec;
  const snapshot=snapshots.get(r.job_id+':'+r.item_id+':'+r.period+':'+r.kind);
  if(!snapshot||!REPORT_KINDS.includes(r.kind)||!REPORT_FORMATS.includes(r.format)||r.kind!==spec.kind||r.format!==spec.format
    ||r.account_code!==(spec.code??null)||r.artifact_key!==job.job_key+'#'+item.item_key+'#'+r.period+'#'+r.stage_key
    ||!['publishing','published','invalid'].includes(r.status)||r.mime!==mimes[r.format]
    ||typeof r.relative_path!=='string'||r.relative_path!==batchArtifactPath(job.job_key,item.item_key,r.period,spec)
    ||!batchDigest(r.snapshot_hash)||!batchDigest(r.bytes_hash)||!positive(r.bytes)
    ||!positive(r.attempt)||r.attempt>stage.attempt||!batchIso(r.created_at)||!batchIso(r.updated_at))return false;
  const time=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
  if(!time(r.render_started))return false;
  if(r.format==='csv') {if(r.worker_thread_id!==null||r.render_finished!==null)return false;}
  else if(!positive(r.worker_thread_id)||!time(r.render_finished)||r.render_finished<r.render_started)return false;
  // 当前认领的制品绑定该认领，即使尚未发布文件或保存检查点。
  // 旧尝试可能比被替换的可变快照，或更新的失败/运行中认领存在更久。
  if(r.attempt===stage.attempt&&r.snapshot_hash!==stage.input_hash)return false;
  if(stage.status===STAGE_STATUS.SUCCEEDED) {
   const e=readSavedJson(stage.evidence_json);
   if(r.status!=='published'||r.snapshot_hash!==stage.input_hash||r.snapshot_hash!==e.snapshotHash
     ||r.bytes_hash!==stage.outcome_hash||r.bytes_hash!==e.bytesHash||r.bytes!==e.bytes
     ||r.artifact_key!==e.artifactKey||r.relative_path!==e.relativePath
     ||r.kind!==e.kind||r.format!==e.format||r.account_code!==(e.code??null))return false;
  }
  const latestHash=sha256(canonicalJson({dtoHash:snapshot.dto_hash,businessHash:snapshot.business_hash,format:r.format,code:r.account_code}));
  // reportInputHash 不包含 CSV 字节。只对当前运行中的发布比较可变 CSV；
  // 旧制品或已有检查点的制品保留各自字节证据。
  if(r.format==='csv'&&r.attempt===stage.attempt&&stage.status===STAGE_STATUS.RUNNING
    &&r.status==='publishing'&&r.snapshot_hash===latestHash
    &&(snapshot.csv_text===null||r.bytes_hash!==snapshot.csv_hash||r.bytes!==Buffer.byteLength(snapshot.csv_text,'utf8')))return false;
 }
 // persistSnapshot 先于 claimStage；制品登记在渲染之后。
 // 成功检查点须保留自己的元组，即使证据指向另一项。
 for(const stage of actualStages)if(stage.stage_key.startsWith('report:')) {
  const key=stage.item_id+':'+stage.period+':'+stage.stage_key;
  const spec=expectedStages.get(key).spec,item=itemMap.get(stage.item_id);
  const snapshot=snapshots.get(item.job_id+':'+item.id+':'+stage.period+':'+spec.kind);
  if(stage.attempt>0&&!snapshot)return false;
  if(stage.status===STAGE_STATUS.SUCCEEDED&&(!snapshot||!artifacts.has(key)))return false;
 }
 return true;
}

function batchContentValid(db,version) {
 const component=db.prepare('SELECT * FROM local_batch_component').all();
 if(component.length!==1||component[0].component!==LOCAL_BATCH_COMPONENT||component[0].version!==version||!batchIso(component[0].updated_at)||(component[0].note!==null&&typeof component[0].note!=='string'))return false;
 const jobs=db.prepare('SELECT * FROM local_batch_jobs').all(),items=db.prepare('SELECT * FROM local_batch_items').all();
 const jobMap=new Map(),itemMap=new Map(items.map(r=>[r.id,r]));
 for(const j of jobs){const m=readSavedJson(j.manifest_json),validated=parseManifest(m, true);if(!validated.ok||canonicalJson(validated.manifest)!==j.manifest_json||!positive(j.id)||!batchTech(j.job_key)||!batchDigest(j.manifest_hash)||sha256(j.manifest_json)!==j.manifest_hash||m.jobKey!==j.job_key||m.schemaVersion!==1||!Array.isArray(m.items)||m.concurrency!==j.concurrency||!Number.isInteger(j.concurrency)||j.concurrency<1||j.concurrency>8||!batchPath(j.output_dir)||!Object.values(JOB_STATUS).includes(j.status)||![0,1].includes(j.cancel_requested)||!batchIso(j.created_at)||!batchIso(j.updated_at))return false;jobMap.set(j.id,{...j,manifest:m});}
 for(const r of items){const j=jobMap.get(r.job_id),m=j?.manifest.items.find(i=>i.itemKey===r.item_key);if(!positive(r.id)||!m||m.source?.enterpriseKey!==r.enterprise_key||m.source?.system!==r.source_system||m.source?.enterpriseName!==r.enterprise_name||!Object.values(ITEM_STATUS).includes(r.status)||!batchIso(r.created_at)||!batchIso(r.updated_at)||(r.account_set_id!==null&&!positive(r.account_set_id)))return false;}
 for(const j of jobMap.values())if(j.manifest.items.length!==items.filter(i=>i.job_id===j.id).length)return false;
 const inputs=db.prepare('SELECT * FROM local_batch_inputs').all(),inputMap=new Map(inputs.map(r=>[r.input_key,r]));
 for(const r of inputs){const item=itemMap.get(r.item_id),j=jobMap.get(r.job_id),m=j?.manifest.items.find(i=>i.itemKey===item?.item_key)?.periods?.find(p=>p.period===r.period)?.imports?.find(i=>i.batchId===r.batch_id);const bytes=Buffer.from(r.content);
  if(!item||item.job_id!==r.job_id||!m||r.input_key!==r.job_id+':'+r.item_id+':'+r.batch_id||!batchDigest(r.source_hash)||sha256(bytes)!==r.source_hash||r.bytes!==bytes.length||!batchIso(r.created_at))return false;
  const payload=JSON.parse(bytes.toString('utf8'));if(!isPlainObject(payload))return false;
  if(r.source_path===null){if(m.payloadFile||!isPlainObject(m.payload)||canonicalJson(m.payload)!==bytes.toString('utf8'))return false;}else if(!batchPath(r.source_path)||!m.payloadFile)return false;
 }
 const expectedStages=new Map();
 for(const j of jobMap.values()) {
  const copy=JSON.parse(j.manifest_json);
  for(const mi of copy.items)for(const period of mi.periods)for(const imp of period.imports) {
   const item=items.find(i=>i.job_id===j.id&&i.item_key===mi.itemKey);
   const saved=inputMap.get(j.id+':'+item.id+':'+imp.batchId);if(!saved||saved.period!==period.period)return false;
   imp.payloadFile=null;imp.payload=JSON.parse(Buffer.from(saved.content).toString('utf8'));
  }
  for(const plan of buildManifestPlan({manifest:copy,manifestDir:'.'}, true).plans) {
   const item=items.find(i=>i.job_id===j.id&&i.item_key===plan.itemKey);
   for(const stage of plan.stages) {
    if(stage.stageKey.startsWith('import:'))stage.spec.payloadHash=inputMap.get(j.id+':'+item.id+':'+stage.spec.batchId).source_hash;
    expectedStages.set(item.id+':'+stage.period+':'+stage.stageKey,{...stage,jobKey:j.job_key,itemKey:item.item_key});
   }
  }
 }
 const actualStages=db.prepare('SELECT * FROM local_batch_stages').all();if(actualStages.length!==expectedStages.size)return false;
 for(const r of actualStages){const item=itemMap.get(r.item_id),j=jobMap.get(item?.job_id);const spec=readSavedJson(r.spec_json),evidence=readSavedJson(r.evidence_json);
  if(!positive(r.id)||!j||!/^\d{4}-\d{2}$/.test(r.period)||!expectedStages.has(r.item_id+':'+r.period+':'+r.stage_key)||!positive(r.stage_order)||!Object.values(STAGE_STATUS).includes(r.status)||!Number.isSafeInteger(r.attempt)||r.attempt<0||!batchIso(r.updated_at)||(r.input_hash!==null&&!batchDigest(r.input_hash))||(r.outcome_hash!==null&&!batchDigest(r.outcome_hash)))return false;
  const expected=expectedStages.get(r.item_id+':'+r.period+':'+r.stage_key);
  if(r.stage_order!==expected.order||canonicalJson(spec)!==canonicalJson(expected.spec))return false;
  const h=sha256(canonicalJson({jobKey:j.job_key,itemKey:item.item_key,period:r.period,stageKey:r.stage_key,spec}));
  if(r.stage_key.startsWith('report:')&&r.attempt>0) {
   // 重试认领新尝试前，快照可能被覆盖；只有成功的检查点
   // 持有该尝试输入哈希的不可变证据。
   if(!batchDigest(r.input_hash))return false;
   if(r.status===STAGE_STATUS.SUCCEEDED&&(!batchDigest(evidence.snapshotHash)||r.input_hash!==evidence.snapshotHash))return false;
  }else if(r.input_hash!==h)return false;
  if(r.stage_key.startsWith('import:')){const input=inputMap.get(j.id+':'+item.id+':'+spec.batchId);if(!input||input.period!==r.period||spec.payloadHash!==input.source_hash)return false;}
 }
 if(!batchReportRowsValid(db,{jobMap,itemMap,actualStages,expectedStages}))return false;
 for(const r of db.prepare('SELECT * FROM local_batch_locks').all())if(!( /^job:[1-9][0-9]*$/.test(r.resource_key)||/^account-set:[1-9][0-9]*$/.test(r.resource_key)||(r.resource_key.startsWith('book:')&&r.resource_key.length<=133&&!/[\u0000-\u001f\u007f]/.test(r.resource_key)&&r.resource_key.length>5))||!batchTech(r.owner_instance)||!positive(r.fencing_token)||(r.pid!==null&&!positive(r.pid))||!batchIso(r.acquired_at)||!batchIso(r.heartbeat_at)||!batchIso(r.lease_expires_at))return false;
 if(version===3) {
  const epochs=new Map();
  for(const r of db.prepare('SELECT * FROM local_batch_lock_epochs').all()) {
   if(!validResourceKey(r.resource_key)||!positive(r.last_token))return false;epochs.set(r.resource_key,r.last_token);
  }
  for(const r of db.prepare('SELECT * FROM local_batch_locks').all())if(!validResourceKey(r.resource_key)||!positive(r.pid)||epochs.get(r.resource_key)!==r.fencing_token)return false;
 }
 if(version===1)return true;
 const instances=db.prepare('SELECT * FROM local_batch_database_instances').all(),ids=new Map(instances.map(r=>[r.instance_id,r]));
 const active=instances.filter(r=>r.is_active===1);if(active.length!==1)return false;
 const audit=inspectAuditSchema(db);if(audit.state!=='not_installed'&&!audit.ok)return false;
 for(const r of instances){if(!batchUuid(r.instance_id)||!batchIso(r.created_at)||![0,1].includes(r.is_active)||!['initial','restore-new'].includes(r.origin)||!['ready','restore_pending'].includes(r.write_state))return false;
  if(r.origin==='initial'){if(r.parent_instance_id!==null||r.restore_operation_id!==null||r.source_backup_digest!==null||r.write_state!=='ready')return false;}
  else if(!ids.has(r.parent_instance_id)||!batchTech(r.restore_operation_id)||!batchDigest(r.source_backup_digest))return false;
  const seen=new Set();let cur=r;while(cur){if(seen.has(cur.instance_id))return false;seen.add(cur.instance_id);cur=cur.parent_instance_id===null?null:ids.get(cur.parent_instance_id);if(cur===undefined)return false;}
  if(r.audit_instance_id!==null&&(audit.state==='not_installed'||!db.prepare('SELECT 1 FROM audit_database_instances WHERE instance_id=?').get(r.audit_instance_id)))return false;
 }
 if(audit.ok&&active[0].audit_instance_id!==audit.activeInstanceId)FAIL('batch_instance_mismatch');
 const jb=db.prepare('SELECT * FROM local_batch_job_bindings').all(),ib=db.prepare('SELECT * FROM local_batch_input_bindings').all();
 for(const r of jb)if(!ids.has(r.database_instance_id)||!jobMap.has(r.job_id)||!batchIso(r.bound_at)||!['bound','disabled'].includes(r.output_state)||(r.output_state==='bound'?!batchPath(r.output_root):r.output_root!==null))return false;
 for(const r of ib){const input=inputMap.get(r.input_key);if(!ids.has(r.database_instance_id)||!input||!batchIso(r.bound_at)||!['source','inline','saved_snapshot','disabled'].includes(r.mode)||(r.mode==='source'?!batchPath(r.source_path):r.source_path!==null)||(r.mode==='inline'&&input.source_path!==null))return false;}
 if(jobs.some(j=>!jb.some(r=>r.database_instance_id===active[0].instance_id&&r.job_id===j.id))||inputs.some(i=>!ib.some(r=>r.database_instance_id===active[0].instance_id&&r.input_key===i.input_key)))return false;
 return true;
}

export function inspectBatchSchema(db) {
 const any=db.prepare("SELECT 1 FROM sqlite_master WHERE lower(name) GLOB 'local_batch_*' OR lower(name) GLOB 'idx_local_batch_*'").get();
 if(!any)return {state:'not_installed',ok:false,version:0,present:[],tables:[],problems:[]};
 let version=0;const problems=[];
 try {version=readBatchVersion(db)??0;if(![1,2,3].includes(version))problems.push('version_invalid');
  else {if(canonicalJson(batchSchemaFacts(db,version))!==canonicalJson(batchComponentContract(version).facts))problems.push('structure_mismatch');
   if(!problems.length&&!batchContentValid(db,version))problems.push('content_invalid');}
 }catch(e){if(e.code==='batch_instance_mismatch')problems.push('instance_mismatch');else problems.push('structure_or_content_invalid');}
 return {state:problems.length?'invalid':'ok',ok:problems.length===0,version,tables:[...batchTables(version)],present:LOCAL_BATCH_TABLES.filter(t=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t)),problems};
}

export function assertBatchSchema(db) {const s=inspectBatchSchema(db);if(!s.ok)FAIL(s.problems.includes('instance_mismatch')?'batch_instance_mismatch':s.version>3?'batch_schema_future_version':'batch_schema_invalid');return s;}

export function readBatchInstance(db) {const s=assertBatchSchema(db);if(s.version<2)FAIL('migration_requires_backup',{},'Run install --data-dir <dir> --out-dir <new-backup-dir> first');return db.prepare('SELECT * FROM local_batch_database_instances WHERE is_active=1').get();}

// ---------------------------------------------------------------- 批处理清单（schemaVersion=1）
export const MANIFEST_LIMITS = Object.freeze({
  manifestBytes: 4 * 1024 * 1024,
  payloadBytes: 16 * 1024 * 1024,
  items: 200,
  periods: 36,
  importsPerPeriod: 10,
  voucherRefs: 2000,
  reportsPerPeriod: 10,
  concurrencyMax: 8,
  concurrencyDefault: 4,
});

const JOB_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const ITEM_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const BATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const CONTROL_RE = /[\u0000-\u001F\u007F]/;

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const ALLOWED = {
  root: ["schemaVersion", "jobKey", "concurrency", "items"],
  item: ["itemKey", "source", "accountSetId", "periods"],
  source: ["system", "enterpriseKey", "enterpriseName"],
  period: ["period", "imports", "post", "depreciation", "carryforward", "periodCheck", "close", "reports"],
  import: ["batchId", "mode", "payloadFile", "payload", "confirmNewBinding"],
  post: ["vouchers"],
  voucherRef: ["voucherId", "sourceVoucherId"],
  carryforward: ["yearEnd"],
  report: ["kind", "formats", "code"],
};

// 复算历史阶段稳定键，仅供持久化结构核验。
const harnessStoreIdentity=path=>process.platform==='win32'?resolve(path).toLowerCase():resolve(path);

const harnessBatchStageKey=task=>`harness:${task.taskId}:${sha256(canonicalJson({storePath:harnessStoreIdentity(task.storePath),taskId:task.taskId}))}`;

function rejectUnknownKeys(raw, allowed, where, errors) {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) errors.push(`${where} 含未知字段：${key}（schemaVersion=1 只接受白名单字段）`);
  }
}

export const isFiniteInt = (value) => typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);

function text(raw, where, errors, { required = false, max = 128 } = {}) {
  if (raw === undefined || raw === null) {
    if (required) errors.push(`${where} 必填`);
    return "";
  }
  if (typeof raw !== "string") { errors.push(`${where} 必须是文本`); return ""; }
  const value = raw.trim();
  if (required && !value) errors.push(`${where} 不能为空`);
  if (value.length > max) errors.push(`${where} 过长（上限 ${max} 字符）`);
  if (CONTROL_RE.test(value)) errors.push(`${where} 含控制字符`);
  return value;
}

export function parseManifest(raw, readHistoricalStages) {
  const errors = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ["manifest 必须是 JSON 对象"], manifest: null };
  rejectUnknownKeys(raw, ALLOWED.root, "manifest", errors);
  if (raw.schemaVersion !== 1) errors.push("schemaVersion 必须为 1");
  const jobKey = text(raw.jobKey, "jobKey", errors, { required: true, max: 128 });
  if (jobKey && !JOB_KEY_RE.test(jobKey)) errors.push("jobKey 只允许 [A-Za-z0-9._:-]，且以字母或数字开头");
  let concurrency = MANIFEST_LIMITS.concurrencyDefault;
  if (raw.concurrency !== undefined) {
    if (!isFiniteInt(raw.concurrency) || raw.concurrency < 1 || raw.concurrency > MANIFEST_LIMITS.concurrencyMax) {
      errors.push(`concurrency 必须是 1..${MANIFEST_LIMITS.concurrencyMax} 的整数`);
    } else concurrency = raw.concurrency;
  }
  const items = [];
  if (!Array.isArray(raw.items) || raw.items.length === 0) errors.push("items 必须是非空数组");
  else if (raw.items.length > MANIFEST_LIMITS.items) errors.push(`items 数量超过上限 ${MANIFEST_LIMITS.items}`);
  const seenItemKeys = new Set();
  const seenEnterprises = new Set();
  (Array.isArray(raw.items) ? raw.items : []).forEach((rawItem, index) => {
    const where = `items[${index}]`;
    if (!isPlainObject(rawItem)) { errors.push(`${where} 必须是对象`); return; }
    rejectUnknownKeys(rawItem, ALLOWED.item, where, errors);
    const itemKey = text(rawItem.itemKey, `${where}.itemKey`, errors, { required: true, max: 128 });
    if (itemKey && !ITEM_KEY_RE.test(itemKey)) errors.push(`${where}.itemKey 只允许 [A-Za-z0-9._:-]，且以字母或数字开头`);
    if (itemKey && seenItemKeys.has(itemKey)) errors.push(`${where}.itemKey 重复：${itemKey}`);
    if (itemKey) seenItemKeys.add(itemKey);
    const source = rawItem.source;
    const sourceValue = { system: "", enterpriseKey: "", enterpriseName: "" };
    if (!isPlainObject(source)) errors.push(`${where}.source 必须显式提供 { system, enterpriseKey }`);
    else {
      rejectUnknownKeys(source, ALLOWED.source, `${where}.source`, errors);
      sourceValue.system = text(source.system, `${where}.source.system`, errors, { required: true, max: 64 });
      sourceValue.enterpriseKey = text(source.enterpriseKey, `${where}.source.enterpriseKey`, errors, { required: true, max: 128 })
        .normalize("NFKC").trim();
      sourceValue.enterpriseName = text(source.enterpriseName, `${where}.source.enterpriseName`, errors, { max: 200 });
      if (!/^[A-Za-z0-9\u4e00-\u9fa5]/.test(sourceValue.enterpriseKey) && sourceValue.enterpriseKey) {
        errors.push(`${where}.source.enterpriseKey 必须以字母、数字或汉字开头（规范企业身份，不用名称猜认）`);
      }
    }
    if (sourceValue.enterpriseKey && seenEnterprises.has(sourceValue.enterpriseKey)) {
      errors.push(`${where}.source.enterpriseKey 在本 job 内重复：${sourceValue.enterpriseKey}（一家企业只有一个账套）`);
    }
    if (sourceValue.enterpriseKey) seenEnterprises.add(sourceValue.enterpriseKey);
    let accountSetId = null;
    if (rawItem.accountSetId !== undefined && rawItem.accountSetId !== null) {
      if (!isFiniteInt(rawItem.accountSetId) || rawItem.accountSetId <= 0) errors.push(`${where}.accountSetId 必须是正整数`);
      else accountSetId = rawItem.accountSetId;
    }
    const periods = [];
    if (!Array.isArray(rawItem.periods) || rawItem.periods.length === 0) errors.push(`${where}.periods 必须是非空数组`);
    else if (rawItem.periods.length > MANIFEST_LIMITS.periods) errors.push(`${where}.periods 超过上限 ${MANIFEST_LIMITS.periods}`);
    let lastPeriod = "";
    const seenPeriods = new Set();
    const seenBatchIds = new Set();
    (Array.isArray(rawItem.periods) ? rawItem.periods : []).forEach((rawPeriod, pIndex) => {
      const pWhere = `${where}.periods[${pIndex}]`;
      if (!isPlainObject(rawPeriod)) { errors.push(`${pWhere} 必须是对象`); return; }
      const allowedPeriod = readHistoricalStages ? [...ALLOWED.period, "harnessTasks"] : ALLOWED.period;
      rejectUnknownKeys(rawPeriod, allowedPeriod, pWhere, errors);
      const period = text(rawPeriod.period, `${pWhere}.period`, errors, { required: true, max: 7 });
      if (period && !PERIOD_RE.test(period)) errors.push(`${pWhere}.period 必须是合法的 YYYY-MM（月份 01-12）`);
      if (period) {
        if (seenPeriods.has(period)) errors.push(`${pWhere}.period 重复：${period}`);
        seenPeriods.add(period);
        if (lastPeriod && period <= lastPeriod) errors.push(`${pWhere}.period 必须按年月升序且不重复`);
        lastPeriod = period;
      }
      const imports = [];
      if (rawPeriod.imports !== undefined) {
        if (!Array.isArray(rawPeriod.imports)) errors.push(`${pWhere}.imports 必须是数组`);
        else if (rawPeriod.imports.length > MANIFEST_LIMITS.importsPerPeriod) {
          errors.push(`${pWhere}.imports 超过上限 ${MANIFEST_LIMITS.importsPerPeriod}`);
        }
        (Array.isArray(rawPeriod.imports) ? rawPeriod.imports : []).forEach((rawImport, iIndex) => {
          const iWhere = `${pWhere}.imports[${iIndex}]`;
          if (!isPlainObject(rawImport)) { errors.push(`${iWhere} 必须是对象`); return; }
          rejectUnknownKeys(rawImport, ALLOWED.import, iWhere, errors);
          const batchId = text(rawImport.batchId, `${iWhere}.batchId`, errors, { required: true, max: 128 });
          if (batchId && !BATCH_ID_RE.test(batchId)) errors.push(`${iWhere}.batchId 只允许 [A-Za-z0-9._:-]`);
          if (batchId && seenBatchIds.has(batchId)) errors.push(`${iWhere}.batchId 在本 item 内重复：${batchId}`);
          if (batchId) seenBatchIds.add(batchId);
          const mode = text(rawImport.mode, `${iWhere}.mode`, errors, { required: true, max: 8 });
          if (mode && !["create", "append"].includes(mode)) errors.push(`${iWhere}.mode 只能是 create / append`);
          if (mode === "create" && accountSetId !== null) {
            errors.push(`${iWhere}: item 已声明 accountSetId，不得再使用 mode=create（一家企业只有一个账套）`);
          }
          const hasFile = rawImport.payloadFile !== undefined && rawImport.payloadFile !== null;
          const hasInline = rawImport.payload !== undefined && rawImport.payload !== null;
          if (hasFile === hasInline) errors.push(`${iWhere} 必须且只能提供 payloadFile 或内联 payload 之一`);
          if (hasFile) {
            const file = text(rawImport.payloadFile, `${iWhere}.payloadFile`, errors, { required: true, max: 512 });
            if (file && (file.startsWith("/") || file.startsWith("\\") || /^[A-Za-z]:/.test(file) || file.split(/[\\/]/).includes(".."))) {
              errors.push(`${iWhere}.payloadFile 必须是 manifest 目录内的相对路径（禁止绝对路径与 ..）`);
            }
          }
          if (hasInline && !isPlainObject(rawImport.payload)) errors.push(`${iWhere}.payload 必须是对象`);
          if (rawImport.confirmNewBinding !== undefined && typeof rawImport.confirmNewBinding !== "boolean") {
            errors.push(`${iWhere}.confirmNewBinding 必须是布尔值`);
          }
          imports.push({
            batchId, mode,
            payloadFile: hasFile ? String(rawImport.payloadFile) : null,
            payload: hasInline ? rawImport.payload : null,
            confirmNewBinding: rawImport.confirmNewBinding === true,
          });
        });
      }
      let post = null;
      if (rawPeriod.post !== undefined && rawPeriod.post !== null) {
        if (!isPlainObject(rawPeriod.post)) errors.push(`${pWhere}.post 必须是对象 { vouchers: [...] }`);
        else {
          rejectUnknownKeys(rawPeriod.post, ALLOWED.post, `${pWhere}.post`, errors);
          const vouchers = [];
          if (!Array.isArray(rawPeriod.post.vouchers) || rawPeriod.post.vouchers.length === 0) {
            errors.push(`${pWhere}.post.vouchers 必须是非空数组（必须显式列出要过账的凭证）`);
          } else if (rawPeriod.post.vouchers.length > MANIFEST_LIMITS.voucherRefs) {
            errors.push(`${pWhere}.post.vouchers 超过上限 ${MANIFEST_LIMITS.voucherRefs}`);
          }
          (Array.isArray(rawPeriod.post.vouchers) ? rawPeriod.post.vouchers : []).forEach((ref, rIndex) => {
            const rWhere = `${pWhere}.post.vouchers[${rIndex}]`;
            if (!isPlainObject(ref)) { errors.push(`${rWhere} 必须是 { voucherId } 或 { sourceVoucherId }`); return; }
            rejectUnknownKeys(ref, ALLOWED.voucherRef, rWhere, errors);
            const hasVoucherId = ref.voucherId !== undefined && ref.voucherId !== null;
            const hasSourceId = ref.sourceVoucherId !== undefined && ref.sourceVoucherId !== null;
            if (hasVoucherId === hasSourceId) { errors.push(`${rWhere} 必须且只能提供 voucherId 或 sourceVoucherId`); return; }
            if (hasVoucherId) {
              if (!isFiniteInt(ref.voucherId) || ref.voucherId <= 0) errors.push(`${rWhere}.voucherId 必须是正整数`);
              else vouchers.push({ voucherId: ref.voucherId });
            } else {
              const sourceVoucherId = text(ref.sourceVoucherId, `${rWhere}.sourceVoucherId`, errors, { required: true, max: 128 });
              if (sourceVoucherId) vouchers.push({ sourceVoucherId });
            }
          });
          if (vouchers.length) post = { vouchers };
        }
      }
      let carryforward = null;
      if (rawPeriod.carryforward !== undefined && rawPeriod.carryforward !== null && rawPeriod.carryforward !== false) {
        if (!isPlainObject(rawPeriod.carryforward)) errors.push(`${pWhere}.carryforward 必须是 { yearEnd } 或 false`);
        else {
          rejectUnknownKeys(rawPeriod.carryforward, ALLOWED.carryforward, `${pWhere}.carryforward`, errors);
          if (rawPeriod.carryforward.yearEnd !== undefined && typeof rawPeriod.carryforward.yearEnd !== "boolean") {
            errors.push(`${pWhere}.carryforward.yearEnd 必须是布尔值`);
          } else {
            carryforward = { yearEnd: rawPeriod.carryforward.yearEnd === true };
          }
        }
      }
      for (const flag of ["depreciation", "periodCheck", "close"]) {
        if (rawPeriod[flag] !== undefined && typeof rawPeriod[flag] !== "boolean") {
          errors.push(`${pWhere}.${flag} 必须是布尔值`);
        }
      }
      const reports = [];
      if (rawPeriod.reports !== undefined) {
        if (!Array.isArray(rawPeriod.reports)) errors.push(`${pWhere}.reports 必须是数组`);
        else if (rawPeriod.reports.length > MANIFEST_LIMITS.reportsPerPeriod) {
          errors.push(`${pWhere}.reports 超过上限 ${MANIFEST_LIMITS.reportsPerPeriod}`);
        }
        const seenKinds = new Set();
        (Array.isArray(rawPeriod.reports) ? rawPeriod.reports : []).forEach((rawReport, rIndex) => {
          const rWhere = `${pWhere}.reports[${rIndex}]`;
          if (!isPlainObject(rawReport)) { errors.push(`${rWhere} 必须是对象`); return; }
          rejectUnknownKeys(rawReport, ALLOWED.report, rWhere, errors);
          const kind = text(rawReport.kind, `${rWhere}.kind`, errors, { required: true, max: 32 });
          if (kind && !REPORT_KINDS.includes(kind)) errors.push(`${rWhere}.kind 必须是 ${REPORT_KINDS.join(" / ")}`);
          if (kind && seenKinds.has(kind)) errors.push(`${rWhere}.kind 重复：${kind}`);
          if (kind) seenKinds.add(kind);
          const formats = [];
          if (!Array.isArray(rawReport.formats) || rawReport.formats.length === 0) errors.push(`${rWhere}.formats 必须是非空数组`);
          else for (const format of rawReport.formats) {
            if (!REPORT_FORMATS.includes(format)) errors.push(`${rWhere}.formats 含不支持的格式：${String(format)}`);
            else if (formats.includes(format)) errors.push(`${rWhere}.formats 重复：${format}`);
            else formats.push(format);
          }
          let code = null;
          if (kind === "ledger") {
            code = text(rawReport.code, `${rWhere}.code`, errors, { required: true, max: 32 });
            if (code && !/^[0-9A-Za-z._-]+$/.test(code)) errors.push(`${rWhere}.code 只允许科目编码字符`);
          } else if (rawReport.code !== undefined && rawReport.code !== null) {
            errors.push(`${rWhere}.code 只允许用于 ledger 报表`);
          }
          if (kind && REPORT_KINDS.includes(kind) && formats.length) reports.push({ kind, formats, code });
        });
      }
      const harnessTasks=[];
      if(readHistoricalStages && rawPeriod.harnessTasks!==undefined){
       if(!Array.isArray(rawPeriod.harnessTasks)||rawPeriod.harnessTasks.length>200)errors.push(`${pWhere}.harnessTasks must be an array of at most 200 current native Harness task bindings`);
       else for(const t of rawPeriod.harnessTasks){
        if(!isPlainObject(t)||Object.keys(t).some(k=>!['storePath','taskId','capabilityId','dependencyDigest'].includes(k))||typeof t.storePath!=='string'||!isAbsolute(t.storePath)||!JOB_KEY_RE.test(t.taskId??'')||!['agency.workpaper','agency.posting','agency.annual-calculation','annual.inspect','period.inspect','period.impact','period.carryforward','period.close','period.reopen','period.unpost-derived'].includes(t.capabilityId)||!/^[a-f0-9]{64}$/.test(t.dependencyDigest??''))errors.push(`${pWhere}.harnessTasks invalid explicit task identity/version`);
        else if(harnessTasks.some(old=>old.taskId===t.taskId&&harnessStoreIdentity(old.storePath)===harnessStoreIdentity(t.storePath)))errors.push(`${pWhere}.harnessTasks duplicate task`);
        else harnessTasks.push({...t});
       }
      }
      const selected = harnessTasks.length || imports.length || post || rawPeriod.depreciation === true || carryforward
        || rawPeriod.periodCheck === true || rawPeriod.close === true || reports.length;
      if (!selected) errors.push(`${pWhere} 未选择任何操作（不得以空步骤伪造成功）`);
      if (rawPeriod.close === true && rawPeriod.periodCheck !== true) {
        errors.push(`${pWhere}.close 必须在同一期间显式选择 periodCheck=true（不得跳过期末检查直接封账）`);
      }
      periods.push({
        period,
        imports,
        post,
        depreciation: rawPeriod.depreciation === true,
        carryforward,
        periodCheck: rawPeriod.periodCheck === true,
        close: rawPeriod.close === true,
        reports,
        ...(harnessTasks.length ? {harnessTasks} : {}),
      });
    });
    items.push({ itemKey, source: sourceValue, accountSetId, periods });
  });
  if (errors.length) return { ok: false, errors, manifest: null };
  return { ok: true, errors: [], manifest: { schemaVersion: 1, jobKey, concurrency, items } };
}

function payloadFromFile(manifestDir, relativePath) {
  const baseReal = realpathSync(manifestDir);
  const absolute = resolve(manifestDir, relativePath);
  let real;
  try { real = realpathSync(absolute); } catch { FAIL("payload_file_missing", { payloadFile: relativePath }); }
  if (real !== baseReal && !real.startsWith(baseReal + sep)) FAIL("payload_path_escape", { payloadFile: relativePath });
  const stat = statSync(real);
  if (!stat.isFile()) FAIL("payload_not_file", { payloadFile: relativePath });
  if (stat.size === 0) FAIL("payload_empty", { payloadFile: relativePath });
  if (stat.size > MANIFEST_LIMITS.payloadBytes) FAIL("payload_too_large", { payloadFile: relativePath, bytes: stat.size });
  const bytes = readFileSync(real);
  if (bytes.length !== stat.size) FAIL("payload_read_incomplete", { payloadFile: relativePath });
  assertPayloadObject(bytes, relativePath);
  return { bytes, sourcePath: real };
}

function assertPayloadObject(bytes, label) {
  let value;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { FAIL("payload_invalid_json", { payloadFile: label }); }
  if (!value || typeof value !== "object" || Array.isArray(value)) FAIL("payload_not_object", { payloadFile: label });
  return value;
}

export function buildManifestPlan({ manifest, manifestDir }, readHistoricalStages) {
  const plans = [];
  const inputs = [];
  for (const item of manifest.items) {
    const stages = [];
    let order = 0;
    const push = (period, stageKey, spec, inputHash) => {
      order += 1;
      stages.push({ period, stageKey, order, spec, inputHash });
    };
    const stageHash = (period, stageKey, spec) => sha256(canonicalJson({
      jobKey: manifest.jobKey, itemKey: item.itemKey, period, stageKey, spec,
    }));
    for (const periodSpec of item.periods) {
      const period = periodSpec.period;
      if (readHistoricalStages) {
        for (const task of periodSpec.harnessTasks ?? []) {
          const stageKey = harnessBatchStageKey(task);
          push(period, stageKey, task, stageHash(period, stageKey, task));
        }
      }
      for (const raw of periodSpec.imports) {
        let bytes;
        let sourcePath = null;
        if (raw.payloadFile) {
          const file = payloadFromFile(manifestDir, raw.payloadFile);
          bytes = file.bytes;
          sourcePath = file.sourcePath;
        } else {
          bytes = Buffer.from(canonicalJson(raw.payload), "utf8");
          assertPayloadObject(bytes, "inline");
        }
        const payloadHash = sha256(bytes);
        inputs.push({ itemKey: item.itemKey, period, batchId: raw.batchId, sourcePath, sourceHash: payloadHash, bytes });
        const spec = {
          batchId: raw.batchId, mode: raw.mode,
          confirmNewBinding: raw.confirmNewBinding === true, payloadHash,
        };
        push(period, `${STAGE_KEYS.IMPORT}:${raw.batchId}`, spec, stageHash(period, `${STAGE_KEYS.IMPORT}:${raw.batchId}`, spec));
      }
      if (periodSpec.post) {
        const spec = { vouchers: periodSpec.post.vouchers };
        push(period, STAGE_KEYS.POST, spec, stageHash(period, STAGE_KEYS.POST, spec));
      }
      if (periodSpec.depreciation) {
        const spec = {};
        push(period, STAGE_KEYS.DEPRECIATION, spec, stageHash(period, STAGE_KEYS.DEPRECIATION, spec));
      }
      if (periodSpec.carryforward) {
        const spec = { yearEnd: periodSpec.carryforward.yearEnd === true };
        push(period, STAGE_KEYS.CARRYFORWARD, spec, stageHash(period, STAGE_KEYS.CARRYFORWARD, spec));
      }
      if (periodSpec.periodCheck) {
        const spec = {};
        push(period, STAGE_KEYS.PERIOD_CHECK, spec, stageHash(period, STAGE_KEYS.PERIOD_CHECK, spec));
      }
      if (periodSpec.close) {
        const spec = {};
        push(period, STAGE_KEYS.CLOSE, spec, stageHash(period, STAGE_KEYS.CLOSE, spec));
      }
      for (const report of periodSpec.reports) {
        for (const format of report.formats) {
          const stageKey = `${STAGE_KEYS.REPORT}:${report.kind}:${format}${report.code ? `:${report.code}` : ""}`;
          const spec = { kind: report.kind, format, code: report.code ?? null };
          push(period, stageKey, spec, stageHash(period, stageKey, spec));
        }
      }
    }
    plans.push({ itemKey: item.itemKey, stages });
  }
  return { plans, inputs };
}
