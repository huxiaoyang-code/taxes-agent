// 企业业务记忆组件；连接与企业范围由调用方显式传入，本模块不打开全局账库。
import { assertRestoreWritable } from './local-restore-control.mjs';
import { assertPlainPath } from './auxiliary-storage.mjs';
import { resolve, basename } from 'node:path';
import { statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import {
  sha, canonicalBusinessMemory, quarantineConnection as unknown, inspectBusinessMemorySchema,
  fail, assertConnection, period, BUSINESS_MEMORY_COMPONENT, BUSINESS_MEMORY_DDL, parse,
  digest
} from './business-memory-schema.mjs';

export { BUSINESS_MEMORY_COMPONENT, BUSINESS_MEMORY_TABLES, businessMemoryError, canonicalBusinessMemory, BUSINESS_MEMORY_DDL, businessMemorySchemaFacts, businessMemoryComponentContract, inspectBusinessMemorySchema } from './business-memory-schema.mjs';

export const BUSINESS_MEMORY_SCHEMA_VERSION = 1;

export const businessMemoryDigest = value => sha(canonicalBusinessMemory(value));

export function assertBusinessMemoryReady(db) {
 const state = inspectBusinessMemorySchema(db); fail(state.state === 'not_installed','finance_memory_not_prepared'); fail(!state.ok,'finance_memory_schema_inconsistent'); return state;
}

export function assertBusinessMemoryScope(db, scope) {
 assertConnection(db);
 fail(!scope || !Number.isSafeInteger(scope.accountSetId) || scope.accountSetId <= 0 || typeof scope.enterpriseKey !== 'string' || typeof scope.databaseInstanceId !== 'string' || !period(scope.period),'finance_memory_scope_invalid');
 const rows = db.prepare('SELECT a.id,b.enterprise_key FROM account_sets a JOIN import_enterprise_account_sets b ON b.account_set_id=a.id WHERE a.id=?').all(scope.accountSetId);
 const instances = db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').all();
 fail(rows.length !== 1 || rows[0].enterprise_key !== scope.enterpriseKey || instances.length !== 1 || instances[0].instance_id !== scope.databaseInstanceId,'finance_memory_scope_mismatch');
 return scope;
}

export async function ensureBusinessMemorySchema(db, {dbPath,outDir} = {}) {
 assertRestoreWritable(db); assertConnection(db);
 fail(!dbPath || !outDir,'finance_memory_install_paths_required'); fail(db.isTransaction,'finance_memory_transaction_active');
 const path = assertPlainPath(dbPath), main = db.prepare('PRAGMA database_list').all().find(r => r.name === 'main');
 fail(!main?.file || resolve(main.file).toLowerCase() !== path.toLowerCase(),'finance_memory_database_handle_mismatch');
 fail(db.prepare('SELECT MAX(version) v FROM schema_migrations').get()?.v !== 5,'finance_memory_core_unsupported');
 const LB = await import('./local-backup.mjs'), state = inspectBusinessMemorySchema(db);
 if (state.state !== 'not_installed') { fail(!state.ok,'finance_memory_schema_inconsistent'); LB.assertSupportedDatabaseConnection(db); return {status:'already_installed',version:1}; }
 const before = statSync(path,{bigint:true});
 try { db.exec('BEGIN IMMEDIATE'); } catch (e) { if (db.isTransaction) throw unknown(db); throw e; }
 try {
  LB.assertSupportedDatabaseConnection(db);
  (await import('./local-batch-storage.mjs')).assertBatchMaintenanceReady(db);
  const backup = LB.createBackup({dbPath:path,outDir}); fail(!backup.ok,'finance_memory_backup_failed');
  const checked = LB.verifyBackup({backupDir:backup.backupDir});
  fail(!checked.ok || checked.manifest.snapshot.sha256 !== backup.backupMeta.snapshotSha256 || checked.manifest.source.file !== basename(path),'finance_memory_backup_invalid');
  LB.assertInstallableComponentSet(checked.manifest,BUSINESS_MEMORY_COMPONENT); LB.assertBackupSourceConnection(db,checked.manifest);
  const after = statSync(assertPlainPath(path),{bigint:true}); fail(before.dev !== after.dev || before.ino !== after.ino,'finance_memory_database_replaced');
  for (const sql of BUSINESS_MEMORY_DDL) db.exec(sql);
  db.prepare('INSERT INTO business_memory_component_migrations VALUES(1,?,?,?)').run(new Date().toISOString(),backup.backupMeta.snapshotSha256,backup.backupMeta.snapshotBytes);
  assertBusinessMemoryReady(db); db.exec('COMMIT');
  return {status:'installed',version:1,backupDir:backup.backupDir};
 } catch (e) { try { if (!db.isTransaction) throw unknown(db); db.exec('ROLLBACK'); } catch { throw unknown(db); } throw e; }
}

function transaction(db, scope, fn, verify) {
 assertRestoreWritable(db); assertBusinessMemoryScope(db,scope); assertBusinessMemoryReady(db); fail(db.isTransaction,'finance_memory_transaction_active');
 try { db.exec('BEGIN IMMEDIATE'); } catch (e) { if (db.isTransaction) throw unknown(db); throw e; }
 try { assertBusinessMemoryScope(db,scope); verify?.(); const result = fn(); verify?.(); db.exec('COMMIT'); return result; }
 catch (e) { try { if (!db.isTransaction) throw unknown(db); db.exec('ROLLBACK'); } catch { throw unknown(db); } throw e; }
}

function readAdmission(db,scope) { assertBusinessMemoryScope(db,scope); assertBusinessMemoryReady(db); }

export function readBusinessMemoryState(db,scope) {
 readAdmission(db,scope);
 const r = db.prepare('SELECT * FROM business_memory_state WHERE account_set_id=? AND enterprise_key=? AND period=?').get(scope.accountSetId,scope.enterpriseKey,scope.period);
 return r ? {fingerprint:r.fingerprint,revision:r.revision,indexedAt:r.indexed_at,period:r.period,summary:parse(r.summary_json),sourceState:parse(r.source_state_json)} : null;
}

export function getBusinessMemoryMethod(db,scope,methodRef) {
 readAdmission(db,scope);
 const r = db.prepare('SELECT content_json FROM business_memory_versions WHERE version_id=? AND account_set_id=? AND enterprise_key=?').get(methodRef,scope.accountSetId,scope.enterpriseKey);
 return r ? parse(r.content_json) : null;
}

export function getBusinessMemoryCase(db,scope,caseRef) {
 readAdmission(db,scope); const r = db.prepare('SELECT content_json FROM business_memory_cases WHERE case_ref=? AND account_set_id=? AND enterprise_key=?').get(caseRef,scope.accountSetId,scope.enterpriseKey);
 return r ? parse(r.content_json) : null;
}

function paged(db,scope,options,table,order) {
 readAdmission(db,scope);
 const {topic,objectKey,limit=20,offset=0} = options ?? {};
 fail(!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0,'finance_memory_pagination_invalid');
 const filters = ['account_set_id=?','enterprise_key=?'], args = [scope.accountSetId,scope.enterpriseKey];
 if (table === 'business_memory_cases') { filters.push('period<?'); args.push(scope.period); }
 for (const [key,value] of [['topic',topic],['object_key',objectKey]]) if (value !== undefined) { fail(typeof value !== 'string','finance_memory_filter_invalid'); filters.push(key+'=?'); args.push(value); }
 const where = filters.join(' AND '), total = db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${where}`).get(...args).n;
 return {items:db.prepare(`SELECT content_json FROM ${table} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args,limit,offset).map(r => parse(r.content_json)),total,limit,offset};
}

export const listBusinessMemoryMethods = (db,scope,options) => paged(db,scope,options,'business_memory_versions','topic,object_key,revision DESC');

export const searchBusinessMemoryCases = (db,scope,options) => paged(db,scope,options,'business_memory_cases','priority DESC,period DESC,case_ref');

function appendVersion(db,scope,input) {
 const {topic,objectKey='',effectiveFrom,effectiveTo,authority,definition,evidenceRefs=[],expectedRevision} = input;
 fail(typeof topic !== 'string' || !topic.trim() || topic.length > 128 || typeof objectKey !== 'string' || objectKey.length > 256 || !period(effectiveFrom) || effectiveTo !== undefined && (!period(effectiveTo) || effectiveTo < effectiveFrom) || !['ledger_fact','observed_history','candidate','operator_decision'].includes(authority) || !definition || typeof definition !== 'object' || !Array.isArray(evidenceRefs),'finance_memory_method_invalid');
 const previous = db.prepare('SELECT revision FROM business_memory_topics WHERE account_set_id=? AND topic=? AND object_key=?').get(scope.accountSetId,topic,objectKey)?.revision ?? 0;
 fail(expectedRevision !== undefined && expectedRevision !== previous,'finance_memory_revision_conflict');
 const revision = previous+1, createdAt = new Date().toISOString(), methodRef = 'bm:'+randomUUID();
 if (previous) db.prepare('UPDATE business_memory_topics SET revision=?,updated_at=? WHERE account_set_id=? AND topic=? AND object_key=?').run(revision,createdAt,scope.accountSetId,topic,objectKey);
 else db.prepare('INSERT INTO business_memory_topics VALUES(?,?,?,?,?,?)').run(scope.accountSetId,scope.enterpriseKey,topic,objectKey,revision,createdAt);
 const content = {...input,topic,objectKey,effectiveFrom,authority,definition,evidenceRefs,methodRef,versionRef:methodRef,version:revision,revision,createdAt}; delete content.expectedRevision;
 const encoded = canonicalBusinessMemory(content);
 db.prepare('INSERT INTO business_memory_versions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(methodRef,scope.accountSetId,scope.enterpriseKey,scope.databaseInstanceId,topic,objectKey,revision,effectiveFrom,effectiveTo ?? null,authority,encoded,sha(encoded),createdAt);
 return content;
}

export const appendBusinessMemoryMethodVersion = (db,scope,input,{verify}={}) => transaction(db,scope,() => appendVersion(db,scope,input),verify);

export function replaceBusinessMemoryIndex(db,scope,{fingerprint,cases,methods=[],summary,sourceState},{verify}={}) {
 fail(!digest(fingerprint) || !Array.isArray(cases),'finance_memory_index_invalid');
 return transaction(db,scope,() => {
  const before = db.prepare('SELECT revision,fingerprint FROM business_memory_state WHERE account_set_id=? AND period=?').get(scope.accountSetId,scope.period);
  db.prepare('DELETE FROM business_memory_cases WHERE account_set_id=? AND enterprise_key=?').run(scope.accountSetId,scope.enterpriseKey);
  for (const c of cases) {
   fail(typeof c.sourceKey !== 'string' || typeof c.caseRef !== 'string' || !digest(c.fingerprint) || !period(c.period),'finance_memory_case_invalid');
   const encoded = canonicalBusinessMemory(c);
   db.prepare('INSERT INTO business_memory_cases VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(c.caseRef,scope.accountSetId,scope.enterpriseKey,c.sourceKey,c.topic,c.objectKey ?? '',c.period,c.status,c.authority,c.priority ?? 0,encoded,sha(encoded));
  }
  let methodCount = 0;
  for (const m of methods) {
   const latest = db.prepare('SELECT content_json FROM business_memory_versions WHERE account_set_id=? AND topic=? AND object_key=? AND authority=? ORDER BY revision DESC LIMIT 1').get(scope.accountSetId,m.topic,m.objectKey ?? '',m.authority);
   const signature = value => businessMemoryDigest({definition:value.definition,evidenceRefs:value.evidenceRefs,effectiveFrom:value.effectiveFrom});
   if (!latest || signature(parse(latest.content_json)) !== signature(m)) { appendVersion(db,scope,m); methodCount++; }
  }
  const indexedAt = new Date().toISOString(), revision = (before?.revision ?? 0)+1;
  db.prepare('INSERT INTO business_memory_state VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account_set_id,period) DO UPDATE SET enterprise_key=excluded.enterprise_key,fingerprint=excluded.fingerprint,revision=excluded.revision,indexed_at=excluded.indexed_at,summary_json=excluded.summary_json,source_state_json=excluded.source_state_json').run(scope.accountSetId,scope.enterpriseKey,scope.period,fingerprint,revision,indexedAt,canonicalBusinessMemory(summary),canonicalBusinessMemory(sourceState));
  return {fingerprint,revision,indexedAt,summary,caseCount:cases.length,methodCount:db.prepare('SELECT COUNT(*) n FROM business_memory_versions WHERE account_set_id=? AND enterprise_key=?').get(scope.accountSetId,scope.enterpriseKey).n,newMethodCount:methodCount,changed:before?.fingerprint !== fingerprint};
 },verify);
}

export function recordBusinessMemoryRun(db,scope,input) {
 return transaction(db,scope,() => {
  const method = getBusinessMemoryMethod(db,scope,input.methodRef); fail(!method,'finance_memory_method_missing');
  const runId = 'bmr:'+randomUUID(), createdAt = new Date().toISOString(), content = {...input,runId,createdAt,methodRef:method.methodRef,methodVersion:method.version,period:input.period ?? scope.period};
  fail(!period(content.period) || typeof content.status !== 'string','finance_memory_run_invalid');
  const encoded = canonicalBusinessMemory(content);
  db.prepare('INSERT INTO business_memory_runs VALUES(?,?,?,?,?,?,?,?,?,?)').run(runId,scope.accountSetId,scope.enterpriseKey,scope.databaseInstanceId,method.methodRef,content.period,content.status,encoded,sha(encoded),createdAt);
  return content;
 });
}
