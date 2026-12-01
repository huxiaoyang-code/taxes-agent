// 业务记忆组件结构、版本和内容校验。

import { createHash } from 'node:crypto';
import { sqlReferencesNamespace } from './local-audit-schema.mjs';
import { DatabaseSync } from 'node:sqlite';

export const BUSINESS_MEMORY_COMPONENT = 'business-memory';

export const BUSINESS_MEMORY_TABLES = Object.freeze(['business_memory_component_migrations','business_memory_topics','business_memory_versions','business_memory_cases','business_memory_state','business_memory_runs'].sort());

export const businessMemoryError = code => Object.assign(new Error(code), { code });

export const fail = (condition, code) => { if (condition) throw businessMemoryError(code); };

export const sha = value => createHash('sha256').update(value).digest('hex');

export function canonicalBusinessMemory(value) {
 const seen = new Set();
 const encode = v => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number' && Number.isFinite(v)) return JSON.stringify(v);
  fail(!v || typeof v !== 'object' || seen.has(v), 'finance_memory_json_invalid');
  fail(Array.isArray(v) ? Object.getPrototypeOf(v) !== Array.prototype : ![Object.prototype,null].includes(Object.getPrototypeOf(v)), 'finance_memory_json_invalid');
  seen.add(v);
  const descriptors = Object.getOwnPropertyDescriptors(v), ownKeys = Object.keys(v);
  fail(ownKeys.some(k => !('value' in descriptors[k])), 'finance_memory_json_invalid');
  const keys = ownKeys.filter(k => descriptors[k].value !== undefined);
  const result = Array.isArray(v) ? '[' + v.map(encode).join(',') + ']' : '{' + keys.sort().map(k => JSON.stringify(k) + ':' + encode(descriptors[k].value)).join(',') + '}';
  seen.delete(v); return result;
 };
 return encode(value);
}

const normalize = sql => String(sql).replace(/\s+/g, ' ').trim().replace(/;$/, '');

const immutable = (table, {owned=false}={}) => [
 `CREATE TRIGGER ${table}_immutable_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'finance_memory_history_immutable'); END`,
 `CREATE TRIGGER ${table}_immutable_delete BEFORE DELETE ON ${table}${owned ? ' WHEN EXISTS(SELECT 1 FROM account_sets WHERE id=OLD.account_set_id)' : ''} BEGIN SELECT RAISE(ABORT,'finance_memory_history_immutable'); END`,
];

export const BUSINESS_MEMORY_DDL = Object.freeze([
 `CREATE TABLE business_memory_component_migrations(version INTEGER PRIMARY KEY CHECK(version=1),applied_at TEXT NOT NULL,backup_sha256 TEXT NOT NULL,backup_bytes INTEGER NOT NULL CHECK(backup_bytes>0))`,
 `CREATE TABLE business_memory_topics(account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,enterprise_key TEXT NOT NULL,topic TEXT NOT NULL,object_key TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>=1),updated_at TEXT NOT NULL,PRIMARY KEY(account_set_id,topic,object_key))`,
 `CREATE TABLE business_memory_versions(version_id TEXT PRIMARY KEY,account_set_id INTEGER NOT NULL,enterprise_key TEXT NOT NULL,database_instance_id TEXT NOT NULL,topic TEXT NOT NULL,object_key TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>=1),effective_from TEXT NOT NULL,effective_to TEXT,authority TEXT NOT NULL CHECK(authority IN ('ledger_fact','observed_history','candidate','operator_decision')),content_json TEXT NOT NULL,content_digest TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(account_set_id,topic,object_key,revision),FOREIGN KEY(account_set_id,topic,object_key) REFERENCES business_memory_topics(account_set_id,topic,object_key) ON DELETE CASCADE)`,
 `CREATE TABLE business_memory_cases(case_ref TEXT PRIMARY KEY,account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,enterprise_key TEXT NOT NULL,source_key TEXT NOT NULL,topic TEXT NOT NULL,object_key TEXT NOT NULL,period TEXT NOT NULL,status TEXT NOT NULL,authority TEXT NOT NULL CHECK(authority IN ('ledger_fact','observed_history')),priority INTEGER NOT NULL,content_json TEXT NOT NULL,content_digest TEXT NOT NULL,UNIQUE(account_set_id,source_key))`,
 `CREATE INDEX business_memory_cases_search ON business_memory_cases(account_set_id,topic,object_key,priority DESC,period DESC,case_ref)`,
 `CREATE TABLE business_memory_state(account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,enterprise_key TEXT NOT NULL,period TEXT NOT NULL,fingerprint TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>=1),indexed_at TEXT NOT NULL,summary_json TEXT NOT NULL,source_state_json TEXT NOT NULL,PRIMARY KEY(account_set_id,period))`,
 `CREATE TABLE business_memory_runs(run_id TEXT PRIMARY KEY,account_set_id INTEGER NOT NULL REFERENCES account_sets(id) ON DELETE CASCADE,enterprise_key TEXT NOT NULL,database_instance_id TEXT NOT NULL,version_id TEXT NOT NULL REFERENCES business_memory_versions(version_id) ON DELETE CASCADE,period TEXT NOT NULL,status TEXT NOT NULL,content_json TEXT NOT NULL,content_digest TEXT NOT NULL,created_at TEXT NOT NULL)`,
 `CREATE TRIGGER business_memory_versions_replace BEFORE INSERT ON business_memory_versions WHEN EXISTS(SELECT 1 FROM business_memory_versions WHERE version_id=NEW.version_id OR (account_set_id=NEW.account_set_id AND topic=NEW.topic AND object_key=NEW.object_key AND revision=NEW.revision)) BEGIN SELECT RAISE(ABORT,'finance_memory_history_immutable'); END`,
 `CREATE TRIGGER business_memory_runs_replace BEFORE INSERT ON business_memory_runs WHEN EXISTS(SELECT 1 FROM business_memory_runs WHERE run_id=NEW.run_id) BEGIN SELECT RAISE(ABORT,'finance_memory_history_immutable'); END`,
 // SQLite先移除父账套，再执行外键级联；只有整账删除可清理其记忆。
 // 账套仍存在时，独立删除主题/版本/执行记录（含REPLACE隐式级联）均不得改写历史。
 ...['business_memory_versions','business_memory_runs'].flatMap(table => immutable(table,{owned:true})),
 ...immutable('business_memory_component_migrations'),
]);

const quarantined = new WeakSet();

export const assertConnection = db => fail(quarantined.has(db), 'finance_memory_connection_quarantined');

export function businessMemorySchemaFacts(db) {
 assertConnection(db);
 return db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY name').all().filter(r => r.name.toLowerCase().startsWith('business_memory_') || r.tbl_name.toLowerCase().startsWith('business_memory_') || sqlReferencesNamespace(r.sql,'business_memory_')).map(r => ({...r,sql:r.sql === null ? null : normalize(r.sql)}));
}

let expectedFacts;

function contractFacts() {
 if (!expectedFacts) { const conn = new DatabaseSync(':memory:'); try { for (const sql of BUSINESS_MEMORY_DDL) conn.exec(sql); expectedFacts = businessMemorySchemaFacts(conn); } finally { conn.close(); } }
 return expectedFacts;
}

export const businessMemoryComponentContract = version => {
 fail(version !== 1,'finance_memory_schema_newer');
 return {name:BUSINESS_MEMORY_COMPONENT,version:1,tables:BUSINESS_MEMORY_TABLES,structure:{ddl:BUSINESS_MEMORY_DDL}};
};

export const parse = text => { const value = JSON.parse(text); fail(canonicalBusinessMemory(value) !== text,'finance_memory_schema_inconsistent'); return value; };

export const digest = value => /^[a-f0-9]{64}$/.test(value ?? '');

const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

export const period = value => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

export function inspectBusinessMemorySchema(db, coreVersion) {
 const objects = businessMemorySchemaFacts(db);
 if (!objects.length) return {state:'not_installed',ok:false,present:[],problems:[],objects};
 const problems = [];
 try {
  if (coreVersion === undefined) coreVersion = db.prepare('SELECT MAX(version) v FROM schema_migrations').get()?.v;
  fail(coreVersion !== 5,'finance_memory_core_unsupported');
  fail(canonicalBusinessMemory(objects) !== canonicalBusinessMemory(contractFacts()),'finance_memory_structure_invalid');
  const migrations = db.prepare('SELECT * FROM business_memory_component_migrations').all();
  fail(migrations.length !== 1 || migrations[0].version !== 1 || !iso(migrations[0].applied_at) || !digest(migrations[0].backup_sha256) || !Number.isSafeInteger(migrations[0].backup_bytes) || migrations[0].backup_bytes <= 0,'finance_memory_migration_invalid');
  for (const table of BUSINESS_MEMORY_TABLES.filter(t => t !== 'business_memory_component_migrations')) {
   fail(db.prepare(`SELECT COUNT(*) n FROM ${table} m LEFT JOIN import_enterprise_account_sets b ON b.account_set_id=m.account_set_id WHERE b.enterprise_key IS NOT m.enterprise_key`).get().n > 0,'finance_memory_owner_invalid');
  }
  // 审计组件独立核对其SQL命名空间；跨组件实例关系在内容契约中核实，避免外部FK污染其精确DDL。
  for (const table of ['business_memory_versions','business_memory_runs']) fail(db.prepare(`SELECT COUNT(*) n FROM ${table} m LEFT JOIN audit_database_instances a ON a.instance_id=m.database_instance_id WHERE a.instance_id IS NULL`).get().n > 0,'finance_memory_instance_invalid');
  for (const r of db.prepare('SELECT * FROM business_memory_versions').all()) {
   const v = parse(r.content_json);
   fail(sha(r.content_json) !== r.content_digest || v.methodRef !== r.version_id || v.versionRef !== r.version_id || v.topic !== r.topic || v.objectKey !== r.object_key || v.revision !== r.revision || v.authority !== r.authority || v.effectiveFrom !== r.effective_from || (v.effectiveTo ?? null) !== r.effective_to || !period(v.effectiveFrom) || v.effectiveTo !== undefined && (!period(v.effectiveTo) || v.effectiveTo < v.effectiveFrom) || !iso(r.created_at) || !v.definition || !Array.isArray(v.evidenceRefs),'finance_memory_version_invalid');
  }
  for (const r of db.prepare('SELECT t.*,COUNT(v.version_id) n,MAX(v.revision) latest FROM business_memory_topics t LEFT JOIN business_memory_versions v ON v.account_set_id=t.account_set_id AND v.topic=t.topic AND v.object_key=t.object_key GROUP BY t.account_set_id,t.topic,t.object_key').all()) fail(r.n !== r.revision || r.latest !== r.revision || !iso(r.updated_at),'finance_memory_revision_invalid');
  for (const r of db.prepare('SELECT * FROM business_memory_cases').all()) {
   const c = parse(r.content_json);
   fail(sha(r.content_json) !== r.content_digest || c.caseRef !== r.case_ref || c.topic !== r.topic || c.objectKey !== r.object_key || c.period !== r.period || c.status !== r.status || c.authority !== r.authority || !digest(c.fingerprint) || !period(c.period),'finance_memory_case_invalid');
  }
  for (const r of db.prepare('SELECT * FROM business_memory_state').all()) { parse(r.summary_json); parse(r.source_state_json); fail(!digest(r.fingerprint) || !iso(r.indexed_at) || !period(r.period),'finance_memory_state_invalid'); }
  for (const r of db.prepare('SELECT * FROM business_memory_runs').all()) {
   const run = parse(r.content_json), v = db.prepare('SELECT account_set_id,enterprise_key FROM business_memory_versions WHERE version_id=?').get(r.version_id);
   fail(sha(r.content_json) !== r.content_digest || !v || v.account_set_id !== r.account_set_id || v.enterprise_key !== r.enterprise_key || run.methodRef !== r.version_id || run.runId !== r.run_id || !period(r.period) || !iso(r.created_at),'finance_memory_run_invalid');
  }
 } catch (error) { problems.push({kind:error.code?.startsWith('finance_memory_') ? error.code : 'finance_memory_structure_invalid'}); }
 return {state:problems.length ? 'invalid' : 'ok',ok:!problems.length,version:1,present:BUSINESS_MEMORY_TABLES,tables:BUSINESS_MEMORY_TABLES,objects,problems};
}

export function quarantineConnection(db) { quarantined.add(db); return businessMemoryError('finance_memory_commit_unknown'); }
