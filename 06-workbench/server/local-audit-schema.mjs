// 审计结构、历史事件与终态回执的只读校验。

import {
  auditError as fail, canonicalAuditJson, AUDIT_COMPONENT, normalizeAuditEvent, isTechId,
  auditEventDigest, auditV2EventDigest, auditEventDedupeKey, auditV2DedupeKey,
  auditCanonicalDigest, AUDIT_ACTIONS, AUDIT_ACTORS, auditTargets, AUDIT_TARGET_FIELDS,
  normalizeAuditResultRefs
} from './local-audit.mjs';
import { DatabaseSync, constants as SQL } from 'node:sqlite';

const V1_TABLES=Object.freeze(['audit_components','audit_database_instances','audit_events']);

export const AUDIT_TABLES=Object.freeze([...V1_TABLES,'audit_operations']);

export const AUDIT_INSTANCE_NOTES = Object.freeze(["initial", "restore-new"]);

/**
 * append-only 触发器的规范定义。结构检查逐字比对（忽略空白 / 大小写），
 * 因此「同名但无效」的触发器不会被当成已保护。
 */
export const AUDIT_TRIGGER_SQL = Object.freeze({
  audit_events_no_update: `CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
     BEGIN SELECT RAISE(ABORT, 'audit_events_append_only'); END`,
  audit_events_no_delete: `CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
     BEGIN SELECT RAISE(ABORT, 'audit_events_append_only'); END`,
  // SQLite 默认 recursive_triggers=0：INSERT OR REPLACE 触发的隐式删除**不会**触发 DELETE 触发器，
  // 于是「读原行 → 改 event_id → 按原 seq/dedupe_key 插回」可以悄悄替换历史。
  // 这里在 BEFORE INSERT 阶段（早于冲突行的隐式删除）拒绝任何与既有行冲突的插入，
  // 覆盖默认连接下的 INSERT OR REPLACE / REPLACE INTO / UPSERT；合法幂等仍由
  // appendAuditEvent 在写入前返回已有事件，正常 AUTOINCREMENT 插入（NEW.seq = NULL）不受影响。
  audit_events_no_replace: `CREATE TRIGGER audit_events_no_replace BEFORE INSERT ON audit_events
     WHEN EXISTS (SELECT 1 FROM audit_events
                  WHERE seq = NEW.seq OR event_id = NEW.event_id OR dedupe_key = NEW.dedupe_key)
     BEGIN SELECT RAISE(ABORT, 'audit_events_append_only'); END`,
});

const OUTCOME_CHECK = `('succeeded','rejected','failed','no_change','replayed','interrupted','unknown')`;

export const V1_STATEMENTS = Object.freeze([
  `CREATE TABLE audit_components (
     component TEXT PRIMARY KEY,
     version INTEGER NOT NULL,
     installed_at TEXT NOT NULL,
     note TEXT
   )`,
  `CREATE TABLE audit_database_instances (
     instance_id TEXT PRIMARY KEY,
     created_at TEXT NOT NULL,
     parent_instance_id TEXT,
     is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
     note_code TEXT NOT NULL DEFAULT 'initial' CHECK (note_code IN ('initial','restore-new'))
   )`,
  `CREATE UNIQUE INDEX idx_audit_instances_active
     ON audit_database_instances (is_active) WHERE is_active = 1`,
  `CREATE TABLE audit_events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     event_id TEXT NOT NULL UNIQUE,
     dedupe_key TEXT NOT NULL UNIQUE,
     database_instance_id TEXT NOT NULL,
     occurred_at TEXT NOT NULL,
     action TEXT NOT NULL,
     outcome TEXT NOT NULL CHECK (outcome IN ${OUTCOME_CHECK}),
     result_code TEXT NOT NULL,
     reason_code TEXT NOT NULL DEFAULT 'none',
     actor TEXT NOT NULL,
     operation_id TEXT NOT NULL,
     parent_operation_id TEXT,
     attempt INTEGER NOT NULL CHECK (attempt >= 1),
     account_set_id INTEGER,
     voucher_id INTEGER,
     period TEXT CHECK (period IS NULL OR period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
     job_id TEXT,
     item_id TEXT,
     stage_id TEXT,
     correlation TEXT,
     content_digest TEXT NOT NULL
   )`,
  `CREATE INDEX idx_audit_events_scope ON audit_events (account_set_id, seq)`,
  `CREATE INDEX idx_audit_events_operation ON audit_events (operation_id, attempt, seq)`,
  `CREATE INDEX idx_audit_events_action ON audit_events (action, seq)`,
  `CREATE INDEX idx_audit_events_period ON audit_events (period, seq)`,
  // append-only：审计行不允许被改写 / 删除（业务对象删除不影响这些行，因为事件本身没有外键）。
  // 三个触发器覆盖 UPDATE / DELETE / INSERT OR REPLACE（默认 recursive_triggers=0 也成立）。
  ...Object.values(AUDIT_TRIGGER_SQL),
]);

const OPERATION_SQL = `CREATE TABLE audit_operations (
 database_instance_id TEXT NOT NULL, operation_id TEXT NOT NULL,
 attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 1000000),
 binding_version INTEGER NOT NULL CHECK(binding_version=1), action TEXT NOT NULL, actor TEXT NOT NULL,
 scope_kind TEXT NOT NULL CHECK(scope_kind IN ('database','enterprise','account_set')),
 scope_token TEXT NOT NULL CHECK(length(scope_token)=64 AND scope_token NOT GLOB '*[^a-f0-9]*'),
 targets_json TEXT NOT NULL, parent_operation_id TEXT, parent_attempt INTEGER CHECK(parent_attempt BETWEEN 1 AND 1000000),
 request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^a-f0-9]*'),
 binding_digest TEXT NOT NULL CHECK(length(binding_digest)=64 AND binding_digest NOT GLOB '*[^a-f0-9]*'),
 state TEXT NOT NULL CHECK(state IN ('pending','succeeded','no_change','failed','rejected')),
 terminal_event_id TEXT UNIQUE, receipt_json TEXT, prepared_at TEXT NOT NULL, finished_at TEXT,
 PRIMARY KEY(database_instance_id,operation_id,attempt),
 FOREIGN KEY(database_instance_id) REFERENCES audit_database_instances(instance_id) ON DELETE RESTRICT,
 FOREIGN KEY(terminal_event_id) REFERENCES audit_events(event_id) ON DELETE RESTRICT,
 CHECK((parent_operation_id IS NULL)=(parent_attempt IS NULL)),
 CHECK(parent_operation_id IS NULL OR parent_operation_id<>operation_id),
 CHECK((state='pending' AND terminal_event_id IS NULL AND receipt_json IS NULL AND finished_at IS NULL)
 OR (state<>'pending' AND terminal_event_id IS NOT NULL AND receipt_json IS NOT NULL AND finished_at IS NOT NULL))
)`;

export const IMMUTABLE_OPERATION_COLUMNS = Object.freeze(['database_instance_id','operation_id','attempt','binding_version','action','actor','scope_kind','scope_token','targets_json','parent_operation_id','parent_attempt','request_digest','binding_digest','prepared_at']);

export const AUDIT_OPERATION_TRIGGER_SQL=Object.freeze({
 audit_operations_no_delete:`CREATE TRIGGER audit_operations_no_delete BEFORE DELETE ON audit_operations BEGIN SELECT RAISE(ABORT,'audit_operation_immutable'); END`,
 audit_operations_no_replace:`CREATE TRIGGER audit_operations_no_replace BEFORE INSERT ON audit_operations WHEN NEW.state<>'pending' OR EXISTS(SELECT 1 FROM audit_operations WHERE (database_instance_id=NEW.database_instance_id AND operation_id=NEW.operation_id AND attempt=NEW.attempt) OR (NEW.terminal_event_id IS NOT NULL AND terminal_event_id=NEW.terminal_event_id)) BEGIN SELECT RAISE(ABORT,'audit_operation_immutable'); END`,
 audit_operations_guard_update:`CREATE TRIGGER audit_operations_guard_update BEFORE UPDATE ON audit_operations WHEN OLD.state<>'pending' OR NEW.state NOT IN ('succeeded','no_change','failed','rejected') OR ${IMMUTABLE_OPERATION_COLUMNS.map(k=>`NEW.${k} IS NOT OLD.${k}`).join(' OR ')} BEGIN SELECT RAISE(ABORT,'audit_operation_immutable'); END`,
});

export const V2_STEPS=Object.freeze([
 `ALTER TABLE audit_events ADD COLUMN event_format_version INTEGER NOT NULL DEFAULT 1 CHECK(event_format_version IN (1,2))`,
 OPERATION_SQL,...Object.values(AUDIT_OPERATION_TRIGGER_SQL),
]);

const tablesFor=v=>v===1?V1_TABLES:AUDIT_TABLES;

const normalizeSql=s=>String(s??'').replace(/\s+/g,' ').trim().replace(/;$/,'');

/** 完整实际结构事实，包括隐式索引排序规则、顺序、来源、外键及 rowid。 */
/** 只识别 SQL 标识符：注释、字面量及普通字段名不是依赖。 */
export function sqlReferencesNamespace(sql,prefix) {
 const raw=String(sql??'').match(/--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[(?:\]\]|[^\]])*\]|[A-Za-z_][A-Za-z_0-9]*|[(),.;]/g)??[];
 const tokens=raw.filter(t=>!t.startsWith('--')&&!t.startsWith('/*')).map(t=>{
  const quoted=['"',"'",'\x60','['].includes(t[0]);
  return {quoted,value:(quoted?t.slice(1,-1).replaceAll(t[0]==='['?']]':t[0]+t[0],t[0]==='['?']':t[0]):t).toLowerCase()};
 });
 let expect=false,from=false;const stack=[];
 for(let i=0;i<tokens.length;i++) {
  const {value:t,quoted}=tokens[i];
  if(!quoted&&t==='('){stack.push(from);from=expect||false;continue;}
  if(!quoted&&t===')'){from=stack.pop()??false;expect=false;continue;}
  if(!quoted&&['from','join','update','into','references'].includes(t)){expect=true;if(t==='from')from=true;continue;}
  if(!quoted&&['select','where','group','order','having','limit','union','except','intersect','set','values','begin','end',';'].includes(t)){from=false;expect=false;continue;}
  if(!quoted&&t===','&&from){expect=true;continue;}
  if(expect){if(!quoted&&['only','or','replace','ignore','abort','fail','rollback'].includes(t))continue;
   const name=tokens[i+1]?.value==='.'?tokens[i+2]?.value:t;
   if(name?.startsWith(prefix))return true;expect=false;
  }
 }
 return false;
}

export function auditSchemaFacts(db,version) {
 const tables=tablesFor(version);
 const objects=db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').all().filter(r=>
   tables.includes(r.tbl_name.toLowerCase())||r.name.toLowerCase().startsWith('audit_')||r.name.toLowerCase().startsWith('idx_audit_')||sqlReferencesNamespace(r.sql,'audit_'))
   .map(r=>({...r,sql:r.sql===null?null:normalizeSql(r.sql)}));
 const facts=tables.map(t=>({table:t,
  columns:readAuditMetadata(db,'table_xinfo',t).sort((a,b)=>a.cid-b.cid),
  attributes:readAuditMetadata(db,'table_list',t)[0]??null,
  indexes:readAuditMetadata(db,'index_list',t).sort((a,b)=>a.name.localeCompare(b.name)).map(i=>({...i,keys:readAuditMetadata(db,'index_xinfo',i.name).sort((a,b)=>a.seqno-b.seqno)})),
  foreignKeys:readAuditMetadata(db,'foreign_key_list',t).sort((a,b)=>a.id-b.id||a.seq-b.seq),
 }));
 return {version,objects,tables:facts};
}

const contracts=new Map();

export function auditComponentContract(version) {
 if(version!==1&&version!==2)throw fail('audit_schema_newer');
 if(!contracts.has(version)) {
  const ref=new DatabaseSync(':memory:');
  try {for(const sql of V1_STATEMENTS)ref.exec(sql);if(version===2)for(const sql of V2_STEPS)ref.exec(sql);
   contracts.set(version,canonicalAuditJson(auditSchemaFacts(ref,version)));
  }finally{ref.close();}
 }
 return {name:AUDIT_COMPONENT,version,tables:[...tablesFor(version)],facts:JSON.parse(contracts.get(version))};
}

const iso=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&!Number.isNaN(Date.parse(v))&&new Date(v).toISOString()===v;

export const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);

function eventFromRow(r) {
 return {databaseInstanceId:r.database_instance_id,occurredAt:r.occurred_at,action:r.action,outcome:r.outcome,resultCode:r.result_code,reasonCode:r.reason_code,actor:r.actor,operationId:r.operation_id,parentOperationId:r.parent_operation_id,attempt:r.attempt,
  accountSetId:r.account_set_id,voucherId:r.voucher_id,period:r.period,jobId:r.job_id,itemId:r.item_id,stageId:r.stage_id,correlation:r.correlation};
}

export function validEvent(r) {
 try {
  const e=eventFromRow(r), raw=Object.fromEntries(Object.entries(e).filter(([k])=>!['databaseInstanceId','occurredAt'].includes(k)));
  normalizeAuditEvent(raw,null,{eventId:r.event_id,databaseInstanceId:r.database_instance_id,occurredAt:r.occurred_at});
  if(!isTechId(r.event_id)||!isTechId(r.database_instance_id)||!iso(r.occurred_at)||!Number.isSafeInteger(r.seq)||r.seq<1)return false;
  const v=r.event_format_version??1;
  return (v===1||v===2)&&r.content_digest===(v===1?auditEventDigest(e):auditV2EventDigest(e))&&r.dedupe_key===(v===1?auditEventDedupeKey(e):auditV2DedupeKey(e));
 }catch{return false;}
}

export function parseCanonical(text) {const obj=JSON.parse(text);if(canonicalAuditJson(obj)!==text)throw fail('audit_schema_inconsistent');return obj;}

export function targetsOfRow(r){return parseCanonical(r.targets_json);}

export const bindingOf=r=>auditCanonicalDigest([1,r.action,r.scope_kind,r.scope_token,targetsOfRow(r),r.parent_operation_id,r.parent_attempt,r.request_digest]);

const opKey=r=>canonicalAuditJson([r.database_instance_id,r.operation_id,r.attempt]);

const successCodes=new Set(['ok','import_create_succeeded','import_append_succeeded','import_legacy_succeeded','voucher_post_succeeded','voucher_unpost_succeeded','period_close_succeeded','period_reopen_succeeded','batch_stage_succeeded','batch_job_succeeded','restore_new_succeeded']);

export const terminalCodesValid=(state,code)=>state==='succeeded'?successCodes.has(code):state==='no_change'?code==='no_change':['failed','rejected'].includes(state)&&!successCodes.has(code)&&!['no_change','replayed','unknown','interrupted'].includes(code);

export const receiptFor=(r,e,targets,extra=null)=>({receiptVersion:extra?2:1,databaseInstanceId:r.database_instance_id,operationId:r.operation_id,attempt:r.attempt,state:r.state,resultCode:e.result_code,reasonCode:e.reason_code,eventId:e.event_id,eventSeq:e.seq,targets,...(extra?{resultRefs:extra.resultRefs,resultDigest:extra.resultDigest}:{})});

function contentValid(db,version) {
 const components=db.prepare('SELECT * FROM audit_components').all();
 if(components.length!==1||components[0].component!==AUDIT_COMPONENT||components[0].version!==version||!iso(components[0].installed_at)||!(components[0].note===null||typeof components[0].note==='string'))return false;
 const instances=db.prepare('SELECT * FROM audit_database_instances').all(), ids=new Set(instances.map(r=>r.instance_id));
 if(instances.filter(r=>r.is_active===1).length!==1||instances.some(r=>!isTechId(r.instance_id)||!iso(r.created_at)||![0,1].includes(r.is_active)||!AUDIT_INSTANCE_NOTES.includes(r.note_code)||(r.parent_instance_id!==null&&(!ids.has(r.parent_instance_id)||r.parent_instance_id===r.instance_id))))return false;
 for(const instance of instances) {
  if((instance.note_code==='initial')!==(instance.parent_instance_id===null))return false;
  const seen=new Set();let cursor=instance;
  while(cursor){if(seen.has(cursor.instance_id))return false;seen.add(cursor.instance_id);cursor=cursor.parent_instance_id===null?null:instances.find(r=>r.instance_id===cursor.parent_instance_id);}
 }
 const events=db.prepare('SELECT * FROM audit_events ORDER BY seq').all();
 if(events.some(r=>!ids.has(r.database_instance_id)||!validEvent(r)))return false;
 if(version===1)return true;
 const ops=db.prepare('SELECT * FROM audit_operations ORDER BY database_instance_id,operation_id,attempt').all(), terminals=new Map();
 const eventById=new Map(events.map(e=>[e.event_id,e])),operationByKey=new Map(ops.map(r=>[opKey(r),r]));
 if(eventById.size!==events.length||operationByKey.size!==ops.length)return false;
 for(const r of ops) {
  if(!ids.has(r.database_instance_id)||!isTechId(r.operation_id)||r.binding_version!==1||!AUDIT_ACTIONS.includes(r.action)||!AUDIT_ACTORS.includes(r.actor)||!Number.isSafeInteger(r.attempt)||r.attempt<1||r.attempt>1000000||!['database','enterprise','account_set'].includes(r.scope_kind)||!digest(r.scope_token)||!digest(r.request_digest)||!digest(r.binding_digest)||!iso(r.prepared_at))return false;
  const targets=targetsOfRow(r);
  if(canonicalAuditJson(targets)!==canonicalAuditJson(auditTargets(targets))||r.binding_digest!==bindingOf(r))return false;
  if((r.parent_operation_id===null)!==(r.parent_attempt===null)||r.parent_operation_id!==null&&(!isTechId(r.parent_operation_id)||r.parent_operation_id===r.operation_id||!Number.isSafeInteger(r.parent_attempt)||r.parent_attempt<1||r.parent_attempt>1000000))return false;
  const prior=operationByKey.get(canonicalAuditJson([r.database_instance_id,r.operation_id,r.attempt-1]));
  if(r.attempt>1&&(!prior||!['failed','rejected'].includes(prior.state)||prior.binding_digest!==r.binding_digest))return false;
  if(r.state==='pending') {if(r.terminal_event_id!==null||r.receipt_json!==null||r.finished_at!==null)return false;continue;}
  if(!['succeeded','no_change','failed','rejected'].includes(r.state)||!iso(r.finished_at))return false;
  const e=eventById.get(r.terminal_event_id);
  if(!e||!terminalCodesValid(r.state,e.result_code)||e.event_format_version!==2||e.database_instance_id!==r.database_instance_id||e.operation_id!==r.operation_id||e.attempt!==r.attempt||e.action!==r.action||e.actor!==r.actor||e.parent_operation_id!==r.parent_operation_id||e.outcome!==r.state||e.occurred_at!==r.finished_at)return false;
  const finalTargets=auditTargets(eventFromRow(e));
  if(AUDIT_TARGET_FIELDS.some(k=>targets[k]!==null&&targets[k]!==finalTargets[k]))return false;
  const actual=parseCanonical(r.receipt_json);
  let extra=null; if(actual.receiptVersion===2) {try{extra={resultRefs:normalizeAuditResultRefs(actual.resultRefs),resultDigest:actual.resultDigest};if(!digest(extra.resultDigest))return false;}catch{return false;}}else if(actual.receiptVersion!==1)return false;
  if(canonicalAuditJson(receiptFor(r,e,finalTargets,extra))!==r.receipt_json)return false;
  parseCanonical(r.receipt_json);if(terminals.has(e.event_id))return false;terminals.set(e.event_id,opKey(r));
 }
 return events.every(e=>e.event_format_version!==2||terminals.has(e.event_id));
}

export function inspectAuditSchema(db) {
 const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>r.name);
 const present=AUDIT_TABLES.filter(t=>tables.includes(t));
 let version=0, activeInstanceId=null,activeInstanceCount=0,problems=[];
 const any=db.prepare("SELECT name FROM sqlite_master WHERE lower(name) GLOB 'audit_*' OR lower(name) GLOB 'idx_audit_*'").all().length>0;
 if(!any)return {tables,present:[],installed:false,version:0,target:2,activeInstanceId:null,activeInstanceCount:0,missingTables:[],missingColumns:{},missingTriggers:[],invalidTriggers:[],problems:[],state:'not_installed',ok:false};
 try {
  version=db.prepare('SELECT version FROM audit_components WHERE component=?').get(AUDIT_COMPONENT)?.version??0;
  if(version!==1&&version!==2)problems.push(version>2?'version_newer':'version_unknown');
  else {
   if(canonicalAuditJson(auditSchemaFacts(db,version))!==canonicalAuditJson(auditComponentContract(version).facts))problems.push('structure_mismatch');
   if(!problems.length&&!contentValid(db,version))problems.push('content_invalid');
  }
  const active=db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').all();activeInstanceCount=active.length;if(active.length===1)activeInstanceId=active[0].instance_id;
 }catch{problems.push('structure_or_content_invalid');}
 const missingTables=tablesFor(version===1?1:2).filter(t=>!tables.includes(t));
 return {tables,present,installed:missingTables.length===0,version,target:2,activeInstanceId,activeInstanceCount,missingTables,missingColumns:{},missingTriggers:[],invalidTriggers:[],problems,state:version>2?'unsupported':problems.length?'invalid':'ok',ok:problems.length===0};
}

export function assertInstalledSchema(db){const s=inspectAuditSchema(db);if(!s.ok)throw fail(s.version>2?'audit_schema_newer':'audit_schema_inconsistent');return s;}

export const assertAuditSchema=assertInstalledSchema;

export function currentAuditInstanceId(db){return assertInstalledSchema(db).activeInstanceId;}

const metadataRequests = new WeakMap();
export function isAuditMetadataRead(db, action, kind, target) {
 const request = metadataRequests.get(db);
 return action===SQL.SQLITE_PRAGMA && !!request && kind===request.kind && (target===request.target || target===null);
}
const METADATA_TABLES=new Set(['account_sets','accounts','opening_balances','periods','vouchers','voucher_entries','asset_cards','depreciation_runs','schema_migrations','schema_backups','import_batches','import_voucher_sources','import_enterprise_account_sets','audit_components','audit_database_instances','audit_events','audit_operations','bank_component_migrations','bank_component_backups','bank_accounts','bank_batches','bank_transactions','bank_batch_rows','bank_ambiguities','bank_matches','bank_audit_events','bank_reconcile_runs']);

export function readAuditMetadata(db,kind,target) {
 if(!['table_info','table_xinfo','index_list','index_xinfo','foreign_key_list','table_list'].includes(kind))throw fail('audit_authorization_invalid');
 if(kind==='index_xinfo') {const row=db.prepare("SELECT tbl_name FROM sqlite_master WHERE type='index' AND name=?").get(target);if(!row||!METADATA_TABLES.has(row.tbl_name))throw fail('audit_authorization_invalid');}
 else if(!METADATA_TABLES.has(target))throw fail('audit_authorization_invalid');
 if(metadataRequests.has(db))throw fail('audit_authorization_invalid');
 metadataRequests.set(db,{kind,target});
 try {return kind==='table_list'?db.prepare("SELECT type,ncol,wr,strict FROM pragma_table_list WHERE schema='main' AND name=?").all(target):db.prepare(`SELECT * FROM pragma_${kind}(?)`).all(target);} finally {metadataRequests.delete(db);}
}
