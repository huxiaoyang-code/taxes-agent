// 使用显式句柄的 audit1/2 存储，不连接默认数据库，也不在导入时连接。
import { assertBatchMaintenanceReady } from './local-batch-maintenance.mjs';
import { inspectBatchSchema, assertBatchSchema, readBatchInstance } from './local-batch-schema.mjs';
import {terminalEvent,terminalUpdate} from './local-audit-terminal.mjs';
import {
  auditError as fail, canonicalAuditJson, AUDIT_COMPONENT, isTechnicalRowId, auditTargets,
  AUDIT_TARGET_FIELDS, normalizeAuditEvent, normalizeAuditResultRefs, classifyFailure,
  isTechId, isAuditPeriod, AUDIT_ACTIONS, AUDIT_OUTCOMES, AUDIT_ACTORS, AUDIT_RESULT_CODES
} from './local-audit.mjs';
import { resolve, dirname, basename } from 'node:path';
import fs from 'node:fs';
import { assertRestoreWritable } from './local-restore-control.mjs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync, constants as SQL } from 'node:sqlite';
import { normalizeBinding, requireV2 } from './local-audit-binding.mjs';
import { assertAgencyCommitEvidence } from './agency-business-evidence.mjs';
import { assertWriteCommitFence } from './local-commit-fence.mjs';
import { markBatchFailed as persistIncrementalImportFailure } from './import-storage.mjs';
import { markBatchFailed as persistBankImportFailure } from './bank-batch-failure.mjs';
import {
  AUDIT_TRIGGER_SQL, inspectAuditSchema, assertInstalledSchema, V1_STATEMENTS, V2_STEPS,
  currentAuditInstanceId, IMMUTABLE_OPERATION_COLUMNS, targetsOfRow, parseCanonical,
  terminalCodesValid, digest, isAuditMetadataRead, validEvent
} from './local-audit-schema.mjs';

export { AUDIT_TABLES, AUDIT_INSTANCE_NOTES, AUDIT_TRIGGER_SQL, AUDIT_OPERATION_TRIGGER_SQL, sqlReferencesNamespace, auditSchemaFacts, auditComponentContract, inspectAuditSchema, assertAuditSchema, currentAuditInstanceId, readAuditMetadata } from './local-audit-schema.mjs';

export const AUDIT_TRIGGERS = Object.freeze(Object.keys(AUDIT_TRIGGER_SQL));

/** 结构检查的必需列；缺列时先给固定结构化拒绝，再去查询（避免原始 SQLite 报错）。 */
const AUDIT_REQUIRED_COLUMNS = Object.freeze({
  audit_components: Object.freeze(["component", "version", "installed_at", "note"]),
  audit_database_instances: Object.freeze([
    "instance_id", "created_at", "parent_instance_id", "is_active", "note_code",
  ]),
  audit_events: Object.freeze([
    "seq", "event_id", "dedupe_key", "database_instance_id", "occurred_at", "action", "outcome",
    "result_code", "reason_code", "actor", "operation_id", "parent_operation_id", "attempt",
    "account_set_id", "voucher_id", "period", "job_id", "item_id", "stage_id", "correlation",
    "content_digest",
  ]),
});

const quote=s=>'"'+s.replaceAll('"','""')+'"';

export function ensureAuditSchema(db) {
 const s=inspectAuditSchema(db);if(s.state==='not_installed')throw fail('audit_install_requires_verified_backup');
 assertInstalledSchema(db);return {installed:false,from:s.version,to:s.version,activeInstanceId:s.activeInstanceId};
}

const samePath=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;

function plainFile(file) {
 try {
 if(typeof file!=='string'||!file)throw fail('audit_database_invalid');const full=resolve(file);
 for(let p=full;;p=dirname(p)){const stat=fs.lstatSync(p);if(stat.isSymbolicLink()||!samePath(fs.realpathSync.native(p),resolve(p)))throw fail('audit_database_invalid');if(dirname(p)===p)break;}
 const stat=fs.statSync(full,{bigint:true});if(!stat.isFile()||stat.nlink!==1n)throw fail('audit_database_invalid');
 return {path:full,dev:stat.dev,ino:stat.ino};
 }catch{throw fail('audit_database_invalid');}
}

function identity(db,explicit) {
 const main=db.prepare('PRAGMA database_list').all().find(r=>r.name==='main');if(!main?.file)throw fail('audit_database_invalid');
 const id=plainFile(main.file);if(explicit&&!samePath(id.path,plainFile(explicit).path))throw fail('audit_backup_source_mismatch');return id;
}

const sameIdentity=(a,b)=>samePath(a.path,b.path)&&a.dev===b.dev&&a.ino===b.ino;

const quarantine=new WeakSet(),admissionUnknowns=new WeakMap();

export function auditConnectionQuarantined(db){return quarantine.has(db);}

export function recoverBankAuditAdmission(db){
 const record=admissionUnknowns.get(db);if(!quarantine.has(db))return false;
 if(!record||record.phase!=='pending_commit_busy'||record.authorizationIssued!==false||db.isTransaction||!sameIdentity(record.file,identity(db)))throw fail('audit_unavailable');
 const state=assertInstalledSchema(db);if(state.version!==2||state.activeInstanceId!==record.r.database_instance_id||selectOperation(db,record.r))throw fail('audit_unavailable');
 admissionUnknowns.delete(db);quarantine.delete(db);return true;
}

function connection(db){if(!db||typeof db.exec!=='function'||quarantine.has(db))throw fail('audit_unavailable');if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)throw fail('audit_database_invalid');}

function owner(db){assertRestoreWritable(db);connection(db);if(db.isTransaction)throw fail('audit_transaction_conflict');}

const busy=e=>e?.errcode===5||e?.errcode===6||e?.code==='SQLITE_BUSY'||e?.code==='SQLITE_LOCKED';

function rollback(db){try{if(!db.isTransaction)return false;db.exec('ROLLBACK');return !db.isTransaction;}catch{return false;}}

export async function installAuditSchema(db,{dbPath,outDir}={}) {
 owner(db);if(!dbPath||!outDir)throw fail('audit_install_requires_verified_backup');const before=identity(db,dbPath);
 let s=inspectAuditSchema(db);if(s.state!=='not_installed')assertInstalledSchema(db);
 const LB=await import('./local-backup.mjs');LB.assertSupportedDatabaseConnection(db);
 if(s.version===2)return {installed:false,from:2,to:2,activeInstanceId:s.activeInstanceId};
 try{db.exec('BEGIN IMMEDIATE');}catch(e){if(db.isTransaction){quarantine.add(db);throw fail('audit_commit_unknown');}throw fail(busy(e)?'audit_admission_busy':'audit_unavailable');}
 try {
  if(!sameIdentity(before,identity(db,dbPath)))throw fail('audit_backup_source_mismatch');
  s=inspectAuditSchema(db);if(s.state!=='not_installed')assertInstalledSchema(db);
  LB.assertSupportedDatabaseConnection(db);
  assertBatchMaintenanceReady(db);
  const created=LB.createBackup({dbPath:before.path,outDir});if(!created.ok)throw fail('audit_backup_invalid');
  const verified=LB.verifyBackup({backupDir:created.backupDir});
  if(!verified.ok||verified.status!=='ok'||verified.summary.snapshotBytes!==created.backupMeta.snapshotBytes||verified.summary.snapshotSha256!==created.backupMeta.snapshotSha256||verified.manifest.source.file!==basename(before.path)||canonicalAuditJson(verified.manifest)!==canonicalAuditJson(created.manifest))throw fail('audit_backup_invalid');
  if(s.state==='not_installed')LB.assertInstallableComponentSet(verified.manifest,AUDIT_COMPONENT);
  try{LB.assertBackupSourceConnection(db,verified.manifest);}catch{throw fail('audit_backup_source_mismatch');}
  if(!sameIdentity(before,identity(db,dbPath)))throw fail('audit_backup_source_mismatch');
  const batchBefore=inspectBatchSchema(db);
  if(batchBefore.state!=='not_installed')assertBatchSchema(db);
  const batchActive=[2,3].includes(batchBefore.version)?readBatchInstance(db):null;
  if(s.state==='not_installed') {
   for(const sql of V1_STATEMENTS)db.exec(sql);
   db.prepare('INSERT INTO audit_components VALUES(?,?,?,?)').run(AUDIT_COMPONENT,1,new Date().toISOString(),'LOCAL-06');
   db.prepare('INSERT INTO audit_database_instances VALUES(?,?,?,?,?)').run(randomUUID(),new Date().toISOString(),null,1,'initial');
  }
  for(const sql of V2_STEPS)db.exec(sql);
  db.prepare('UPDATE audit_components SET version=2 WHERE component=?').run(AUDIT_COMPONENT);
  // 在已验证来源保留锁内捕获的 active NULL，才是唯一可写映射。
  if(batchActive?.audit_instance_id===null) {
   const changed=db.prepare('UPDATE local_batch_database_instances SET audit_instance_id=? WHERE instance_id=? AND is_active=1 AND audit_instance_id IS NULL').run(currentAuditInstanceId(db),batchActive.instance_id);
   if(changed.changes!==1)throw fail('audit_schema_inconsistent');
  }
  if(batchBefore.state!=='not_installed')assertBatchSchema(db);
  assertInstalledSchema(db);if(!sameIdentity(before,identity(db,dbPath)))throw fail('audit_backup_source_mismatch');
  db.exec('COMMIT');return {installed:true,from:s.version,to:2,activeInstanceId:currentAuditInstanceId(db),backupDir:created.backupDir};
 }catch(e){if(!rollback(db)){quarantine.add(db);throw fail('audit_commit_unknown');}throw fail(e?.code?.startsWith('audit_')?e.code:'audit_schema_install_failed');}
}

export function openAuditDatabase(file,{readOnly=true}={}) {
 if(typeof file!=='string'||!file)throw fail('audit_operation_invalid');if(readOnly&&!fs.existsSync(file))throw fail('audit_database_missing');
 let db;try{db=new DatabaseSync(file,{readOnly});db.prepare('SELECT name FROM sqlite_master LIMIT 1').all();return db;}catch{try{db?.close();}catch{}throw fail('audit_database_invalid');}
}

export { upgradeRestoreAuditSchema } from './local-backup.mjs';

export { recordRestoreActivation } from './local-backup.mjs';

const EVENT_COLUMNS='*';

const permissions=new WeakMap();

const selectOperation=(db,r)=>db.prepare('SELECT * FROM audit_operations WHERE database_instance_id=? AND operation_id=? AND attempt=?').get(r.database_instance_id,r.operation_id,r.attempt);

function envelope(code,{state='rejected',replayed=false,durability='not_started',retryable=false,needsReview=false,receipt=null}={}){return {ok:state==='succeeded'||state==='no_change',code,state,replayed,durability,retryable,needsReview,receipt};}

function unknown(code='audit_commit_unknown'){return envelope(code,{state:'unknown',durability:'unknown',needsReview:true});}

function terminalEnvelope(r,replayed){const receipt=parseCanonical(r.receipt_json);return envelope(r.state==='succeeded'?'ok':r.state==='no_change'?'no_change':receipt.resultCode,{state:r.state,replayed,durability:'committed',receipt});}

/** 回执是私有一次性对象，仅在 pending 已持久 COMMIT 后签发。 */
export function prepareOperation(db,input) {
 owner(db);const file=identity(db),r=normalizeBinding(db,input,{requireScope:false});
 try{db.exec('BEGIN IMMEDIATE');}catch(e){if(db.isTransaction){quarantine.add(db);return unknown();}return envelope(busy(e)?'audit_admission_busy':'audit_unavailable',{retryable:busy(e)});}
 let saved,phase='admission';
 try {
  if(!sameIdentity(file,identity(db))||requireV2(db).activeInstanceId!==r.database_instance_id)throw fail('audit_authorization_invalid');
  if(normalizeBinding(db,input,{requireScope:false}).binding_digest!==r.binding_digest)throw fail('audit_operation_conflict');
  saved=selectOperation(db,r);
  if(saved){db.exec('ROLLBACK');if(saved.binding_digest!==r.binding_digest)return envelope('audit_operation_conflict');return saved.state==='pending'?unknown('audit_operation_pending'):terminalEnvelope(saved,true);}
  normalizeBinding(db,input);
  const prior=db.prepare('SELECT * FROM audit_operations WHERE database_instance_id=? AND operation_id=? ORDER BY attempt DESC LIMIT 1').get(r.database_instance_id,r.operation_id);
  if((!prior&&r.attempt!==1)||(prior&&(prior.attempt+1!==r.attempt||!['failed','rejected'].includes(prior.state)||prior.binding_digest!==r.binding_digest))){db.exec('ROLLBACK');return envelope('audit_operation_conflict');}
  r.prepared_at=new Date().toISOString();
  const columns=[...IMMUTABLE_OPERATION_COLUMNS,'state'];
  db.prepare(`INSERT INTO audit_operations (${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`).run(...IMMUTABLE_OPERATION_COLUMNS.map(k=>r[k]),'pending');
  phase='pending_commit';db.exec('COMMIT');
 }catch(e){const pendingBusy=phase==='pending_commit'&&busy(e)&&db.isTransaction;if(!rollback(db)){if(pendingBusy)admissionUnknowns.set(db,{phase:'pending_commit_busy',authorizationIssued:false,file,r});quarantine.add(db);return unknown();}throw fail(e?.code?.startsWith('audit_')?e.code:'audit_unavailable');}
 const authorization=Object.freeze(Object.create(null));permissions.set(authorization,{db,file,r,used:false});
 return {...envelope('prepared',{state:'pending',durability:'committed'}),authorization};
}

function resultSpec(value,r,claims=new Map()) {
 try {value=JSON.parse(canonicalAuditJson(value));}catch{throw fail('audit_result_invalid');}
 if(!value||typeof value!=='object'||Array.isArray(value)||typeof value.then==='function')throw fail('audit_result_invalid');
 const keys=Object.keys(value);if(keys.some(k=>!['state','resultCode','reasonCode','targets','resultRefs','resultDigest'].includes(k))||!['succeeded','no_change','failed','rejected'].includes(value.state))throw fail('audit_result_invalid');
 const resultCode=value.resultCode??(value.state==='succeeded'?'ok':value.state),reasonCode=value.reasonCode??'none';
 const inputTargets=targetsOfRow(r),extra=value.targets??{};
 if(!extra||typeof extra!=='object'||Array.isArray(extra)||Object.keys(extra).some(k=>!AUDIT_TARGET_FIELDS.includes(k)))throw fail('audit_result_invalid');
 const targets=auditTargets({...inputTargets,...extra});if(AUDIT_TARGET_FIELDS.some(k=>inputTargets[k]!==null&&inputTargets[k]!==targets[k]))throw fail('audit_result_invalid');
 normalizeAuditEvent({...targets,outcome:value.state,resultCode,reasonCode,action:r.action,actor:r.actor,operationId:r.operation_id,parentOperationId:r.parent_operation_id,attempt:r.attempt});
 if(!terminalCodesValid(value.state,resultCode))throw fail('audit_result_invalid');
 const hasResult=Object.hasOwn(value,'resultRefs')||Object.hasOwn(value,'resultDigest');
 if(hasResult&&(!Object.hasOwn(value,'resultRefs')||!digest(value.resultDigest)))throw fail('audit_result_invalid');
 const resultRefs=hasResult?normalizeAuditResultRefs(value.resultRefs):[];
 for(const ref of resultRefs){if(ref.keyDigest)continue;const owner=referenceOwner(dbForResult.get(r),ref)??claims.get(`${ref.type}:${ref.id}`);if(!owner||(targets.accountSetId!==null&&owner!==targets.accountSetId))throw fail('audit_result_invalid');}
 return {state:value.state,resultCode,reasonCode,targets,...(hasResult?{resultRefs,resultDigest:value.resultDigest}:{})};
}

const dbForResult=new WeakMap();

const REF_SQL=Object.freeze({superseded_voucher:"SELECT account_set_id owner FROM vouchers WHERE id=? AND kind='carryforward' AND status='superseded'",account_set:'SELECT id owner FROM account_sets WHERE id=?',voucher:'SELECT account_set_id owner FROM vouchers WHERE id=?',year_end_voucher:'SELECT account_set_id owner FROM vouchers WHERE id=?',asset_card:'SELECT account_set_id owner FROM asset_cards WHERE id=?',aux_entity:'SELECT account_set_id owner FROM aux_entities WHERE id=?',voucher_entry:'SELECT v.account_set_id owner FROM voucher_entries e JOIN vouchers v ON v.id=e.voucher_id WHERE e.id=?',bank_transaction:'SELECT account_set_id owner FROM bank_transactions WHERE id=?',bank_match:'SELECT account_set_id owner FROM bank_matches WHERE id=?',bank_ambiguity:'SELECT account_set_id owner FROM bank_ambiguities WHERE id=?',bank_reconcile_run:'SELECT account_set_id owner FROM bank_reconcile_runs WHERE id=?'});

function referenceOwner(db,ref){if(!db)return null;try{return db.prepare(REF_SQL[ref.type]).get(ref.id)?.owner??null;}catch{return null;}}

function referenceClaims(db,r){const claims=new Map(),set=targetsOfRow(r).accountSetId;dbForResult.set(r,db);if(!set)return claims;
 for(const [type,sql] of Object.entries(REF_SQL)){if(!r.action.endsWith('.delete'))continue;try {const table=type==='account_set'?'account_sets':type==='asset_card'?'asset_cards':type==='voucher'?'vouchers':null;if(table){const rows=db.prepare(type==='account_set'?'SELECT id FROM account_sets WHERE id=?':`SELECT id FROM ${table} WHERE account_set_id=?`).all(set);for(const row of rows)claims.set(`${type}:${row.id}`,set);}}catch{}}
 return claims;}

const activeOperations=new WeakMap();

function permittedSql(db,predicate,run) {
 const live=activeOperations.get(db); if(!live)return run();
 if(live.permit)throw fail('audit_authorization_invalid');
 live.permit=predicate;try{return run();}finally{live.permit=null;}
}

const CALLBACK_DENIED=new Set([SQL.SQLITE_TRANSACTION,SQL.SQLITE_SAVEPOINT,SQL.SQLITE_PRAGMA,SQL.SQLITE_ATTACH,SQL.SQLITE_DETACH,SQL.SQLITE_ALTER_TABLE,SQL.SQLITE_CREATE_TABLE,SQL.SQLITE_CREATE_INDEX,SQL.SQLITE_CREATE_TRIGGER,SQL.SQLITE_CREATE_VIEW,SQL.SQLITE_DROP_TABLE,SQL.SQLITE_DROP_INDEX,SQL.SQLITE_DROP_TRIGGER,SQL.SQLITE_DROP_VIEW,SQL.SQLITE_CREATE_TEMP_TABLE,SQL.SQLITE_CREATE_TEMP_TRIGGER,SQL.SQLITE_CREATE_TEMP_VIEW,SQL.SQLITE_CREATE_VTABLE,SQL.SQLITE_DROP_VTABLE]);

export function hasActiveAuditExecution(db) { return activeOperations.has(db); }

let savepointSequence=0;

export function withAuditSavepoint(db,fn) {
 const live=activeOperations.get(db);
 if(!live&&db.isTransaction)throw fail('audit_transaction_conflict');
 const name=`audit_body_${++savepointSequence}`;
 const command=(action,sql)=>permittedSql(db,(a,b,c)=>a===SQL.SQLITE_SAVEPOINT&&b===action&&c===name,()=>db.exec(sql));
 command('BEGIN',`SAVEPOINT ${name}`);
 try {const out=fn();if(out&&typeof out.then==='function')throw fail('audit_result_invalid');command('RELEASE',`RELEASE ${name}`);return out;}
 catch(error) {try{command('ROLLBACK',`ROLLBACK TO ${name}`);command('RELEASE',`RELEASE ${name}`);}catch{if(live)live.poisoned=true;throw fail('audit_commit_unknown');}throw error;}
}

export function bindPreparedChildren(db,parentAuthorization,children) {
 owner(db);const parent=permissions.get(parentAuthorization);
 if(!parent||parent.db!==db||parent.used||parent.children||!Array.isArray(children))throw fail('audit_authorization_invalid');
 const seen=new Set();parent.children=children.map(auth=>{const child=permissions.get(auth);if(!child||child.db!==db||child.used||!sameIdentity(child.file,parent.file)||child.r.database_instance_id!==parent.r.database_instance_id||child.r.parent_operation_id!==parent.r.operation_id||child.r.parent_attempt!==parent.r.attempt||seen.has(auth))throw fail('audit_authorization_invalid');seen.add(auth);return child;});
}

export function executePreparedChild(db,authorization,fn) {
 const live=activeOperations.get(db),p=permissions.get(authorization);
 if(!live||!p||p.db!==db||p.used||!live.p.children?.includes(p)||!sameIdentity(p.file,live.p.file)||!sameIdentity(p.file,identityFromLive(db,live))||p.r.parent_operation_id!==live.p.r.operation_id||p.r.parent_attempt!==live.p.r.attempt||p.r.database_instance_id!==live.p.r.database_instance_id)throw fail('audit_authorization_invalid');
 const saved=selectOperation(db,p.r);if(!saved||saved.state!=='pending'||saved.binding_digest!==p.r.binding_digest)throw fail('audit_authorization_invalid');
 p.used=true;const claims=referenceClaims(db,saved);let out,spec,businessError;const previousCurrent=live.current;live.current=p;
 try{try{out=withAuditSavepoint(db,fn);spec=resultSpec(out,saved,claims);}catch(error){businessError=error;const mapped=classifyFailure(error);spec={state:mapped.outcome,resultCode:mapped.resultCode,reasonCode:mapped.reasonCode,targets:targetsOfRow(saved)};if(!['failed','rejected'].includes(spec.state))spec={state:'failed',resultCode:'internal_error',reasonCode:'internal_error',targets:targetsOfRow(saved)};}
 }finally{live.current=previousCurrent;}
 if(!businessError&&!['succeeded','no_change'].includes(spec.state))throw fail('audit_result_invalid');
 // 只有存储层固定的终态写入具有特权，子回调没有特权。
 const result=permittedSql(db,(a,b)=>[SQL.SQLITE_INSERT,SQL.SQLITE_UPDATE].includes(a)&&['audit_events','audit_operations'].includes(b),()=>finish(db,saved,spec));
 if(businessError)throw businessError;return terminalEnvelope(result,false);
}

function identityFromLive(db,live){return permittedSql(db,(a,b)=>a===SQL.SQLITE_PRAGMA&&b==='database_list',()=>identity(db));}

/** 固定连接元数据读取，也可在受审计业务体内使用；不接受回调。 */
export function readAuditDatabasePath(db){return identityFromLive(db,activeOperations.get(db)).path;}

export function executePreparedOperation(db,authorization,fn) {
 owner(db);const p=authorization&&typeof authorization==='object'?permissions.get(authorization):null;
 if(!p||p.db!==db||p.used||typeof fn!=='function')throw fail('audit_authorization_invalid');
 if(!sameIdentity(p.file,identity(db))||requireV2(db).activeInstanceId!==p.r.database_instance_id)throw fail('audit_authorization_invalid');
 try{db.exec('BEGIN IMMEDIATE');}catch(e){if(db.isTransaction){p.used=true;quarantine.add(db);return unknown();}return envelope(busy(e)?'audit_admission_busy':'audit_unavailable',{retryable:busy(e)});}
 let spec, saved, controlledFailure=null;
 try {
  if(!sameIdentity(p.file,identity(db)))throw fail('audit_authorization_invalid');
  saved=selectOperation(db,p.r);if(!saved||saved.state!=='pending'||saved.binding_digest!==p.r.binding_digest)throw fail('audit_authorization_invalid');
  const claims=referenceClaims(db,saved);p.refClaims=claims;
  p.used=true;
  const live={authorization,p,permit:null,poisoned:false};activeOperations.set(db,live);
  db.setAuthorizer((action,a,b)=>{const permit=live.permit;if(permit?permit(action,a,b):isAuditMetadataRead(db,action,a,b))return SQL.SQLITE_OK;return CALLBACK_DENIED.has(action)||[SQL.SQLITE_INSERT,SQL.SQLITE_UPDATE,SQL.SQLITE_DELETE].includes(action)&&String(a).startsWith('audit_')?SQL.SQLITE_DENY:SQL.SQLITE_OK;});
  let result;
  try{result=fn();if(live.poisoned)throw fail('audit_commit_unknown');}finally{activeOperations.delete(db);db.setAuthorizer(null);}
  if(!db.isTransaction)throw fail('audit_commit_unknown');
  spec=resultSpec(result,saved,p.refClaims);
  if(spec.state==='failed'||spec.state==='rejected'){controlledFailure=spec;throw fail('audit_result_invalid');}
  saved=finish(db,saved,spec);
  assertAgencyCommitEvidence(db);
  assertWriteCommitFence(db);
 }catch(e){
  activeOperations.delete(db);try{db.setAuthorizer(null);}catch{}
  if(!rollback(db)){p.bankFailure=null;p.incrementalFailure=null;for(const child of p.children??[]){child.bankFailure=null;child.incrementalFailure=null;}quarantine.add(db);return unknown();}
  if(!p.used)throw fail(e?.code?.startsWith('audit_')?e.code:'audit_unavailable');
  const mapped=controlledFailure??(e?.code==='audit_result_invalid'?{state:'rejected',resultCode:'rejected_validation',reasonCode:'audit_result_invalid',targets:targetsOfRow(p.r)}:{...classifyFailure(e),targets:targetsOfRow(p.r)});
  spec={...mapped,state:mapped.state??mapped.outcome};if(!['failed','rejected'].includes(spec.state))spec={state:'failed',resultCode:'internal_error',reasonCode:'internal_error',targets:targetsOfRow(p.r)};
  const deferred=p.bankFailure,incremental=p.incrementalFailure;p.bankFailure=null;p.incrementalFailure=null;return persistFailure(db,p.r,spec,deferred,p.children??[],incremental);
 }
 try{db.exec('COMMIT');return terminalEnvelope(saved,false);}catch(e){
  if(busy(e)&&db.isTransaction&&rollback(db))return persistFailure(db,p.r,{state:'failed',resultCode:'audit_unavailable',reasonCode:'audit_write_failed',targets:targetsOfRow(p.r)});
  try{rollback(db);}catch{}quarantine.add(db);return unknown();
 }
}

export function deferIncrementalImportFailure(db,error,failure) {
 const live=activeOperations.get(db),owner=live?.current??live?.p;
 if(!owner||!['import.create','import.append'].includes(owner.r.action)||owner.incrementalFailure||(owner.r.action==='import.append'&&failure.accountSetId!==targetsOfRow(owner.r).accountSetId)||(owner.r.action==='import.create'&&failure.accountSetId!==null))throw fail('audit_authorization_invalid');
 const keys=['batchId','sourceSystem','enterpriseKey','mode','accountSetId','contentFingerprint','errorCode','errorMessage'];if(!failure||Object.keys(failure).some(k=>!keys.includes(k)))throw fail('audit_result_invalid');
 owner.incrementalFailure={db,file:owner.file,instance:owner.r.database_instance_id,data:{...failure}};
}

function writeIncrementalFailure(db,r,record){if(!record)return;if(record.db!==db||record.instance!==r.database_instance_id||!sameIdentity(record.file,identity(db))||!['import.create','import.append'].includes(r.action)||(r.action==='import.append'&&record.data.accountSetId!==targetsOfRow(r).accountSetId))throw fail('audit_authorization_invalid');persistIncrementalImportFailure(db,record.data);}

export function deferBankImportFailure(db,error,failure) {
 const live=activeOperations.get(db);
 if(!live||live.p.r.action!=='bank.import'||failure.accountSetId!==targetsOfRow(live.p.r).accountSetId||live.p.bankFailure)throw fail('audit_authorization_invalid');
 const keys=['accountSetId','bankAccountId','batchId','sourceId','currency','period','contentSha256','mappingFingerprint','normalizationVersion','errorCode','errorMessage'];
 if(!failure||Object.keys(failure).some(k=>!keys.includes(k)))throw fail('audit_result_invalid');
 live.p.bankFailure={db,file:live.p.file,data:{...failure},error};
}

function persistFailure(db,r,spec,bankFailure=null,children=[],incrementalFailure=null) {
 try{db.exec('BEGIN IMMEDIATE');const current=selectOperation(db,r);if(!current||current.state!=='pending') {db.exec('ROLLBACK');return current?.receipt_json?terminalEnvelope(current,true):unknown();}
  if(bankFailure){if(bankFailure.db!==db||!sameIdentity(bankFailure.file,identity(db))||r.action!=='bank.import'||bankFailure.data.accountSetId!==targetsOfRow(r).accountSetId||db.prepare('SELECT instance_id FROM audit_database_instances WHERE is_active=1').get()?.instance_id!==r.database_instance_id)throw fail('audit_authorization_invalid');persistBankImportFailure(db,bankFailure.data);}
  writeIncrementalFailure(db,r,incrementalFailure);
  for(const child of children){child.used=true;writeIncrementalFailure(db,child.r,child.incrementalFailure);child.incrementalFailure=null;const row=selectOperation(db,child.r);if(!row||row.state!=='pending'||row.binding_digest!==child.r.binding_digest)throw fail('audit_authorization_invalid');finish(db,row,{state:'failed',resultCode:'failed',reasonCode:'internal_error',targets:targetsOfRow(row)});}
  const saved=finish(db,current,spec);db.exec('COMMIT');if(bankFailure)bankFailure.error.auditRecorded=true;return terminalEnvelope(saved,false);
 }catch{if(!rollback(db)){quarantine.add(db);return unknown();}return unknown('audit_unavailable');}
}

export function queryOperation(db,{databaseInstanceId,operationId,attempt=1}={}) {
 requireV2(db);if(!isTechId(databaseInstanceId)||!isTechId(operationId)||!Number.isSafeInteger(attempt)||attempt<1||attempt>1000000)throw fail('audit_operation_invalid');
 const r=selectOperation(db,{database_instance_id:databaseInstanceId,operation_id:operationId,attempt});
 if(!r)return envelope('not_found');return r.state==='pending'?unknown('audit_operation_pending'):terminalEnvelope(r,true);
}

const toEventDto = (row) => ({
  seq: Number(row.seq),
  eventId: row.event_id,
  databaseInstanceId: row.database_instance_id,
  occurredAt: row.occurred_at,
  action: row.action,
  outcome: row.outcome,
  resultCode: row.result_code,
  reasonCode: row.reason_code,
  actor: row.actor,
  operationId: row.operation_id,
  parentOperationId: row.parent_operation_id ?? null,
  attempt: Number(row.attempt),
  accountSetId: row.account_set_id === null ? null : Number(row.account_set_id),
  voucherId: row.voucher_id === null ? null : Number(row.voucher_id),
  period: row.period ?? null,
  jobId: row.job_id ?? null,
  itemId: row.item_id ?? null,
  stageId: row.stage_id ?? null,
  correlation: row.correlation ?? null,
  contentDigest: row.content_digest,
});

const FILTER_KEYS = Object.freeze([
  "action",
  "outcome",
  "resultCode",
  "actor",
  "operationId",
  "accountSetId",
  "voucherId",
  "period",
  "jobId",
  "itemId",
  "afterSeq",
  "limit",
]);

const DEFAULT_LIMIT = 100;

const MAX_LIMIT = 500;

const requireTechIdFilter = (value, field) => {
  if (!isTechId(value)) throw fail("audit_filter_invalid", { field });
  return value;
};

/**
 * 只读分页查询（**只读**：不改库、不建库）。
 *
 * 过滤条件全部参数化；排序固定为 `seq ASC`，游标 `afterSeq` 稳定（无重复、无遗漏）。
 * 非法过滤值 → `audit_filter_invalid`（不回显原始值，避免注入串或敏感哨兵被回显）。
 *
 * @returns {{events:object[], nextCursor:number|null, hasMore:boolean}}
 */
export function queryAuditEvents(db, filter = {}) {
  if (!db || typeof db.prepare !== "function") throw fail("audit_operation_invalid", { field: "db" });
  assertInstalledSchema(db);
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) {
    throw fail("audit_filter_invalid", { field: "filter" });
  }
  let unknown = 0;
  for (const key of Object.keys(filter)) if (!FILTER_KEYS.includes(key)) unknown += 1;
  if (unknown) throw fail("audit_filter_invalid", { field: "unknown", count: unknown });

  const where = [];
  const params = [];
  const eq = (column, value) => {
    where.push(`${column} = ?`);
    params.push(value);
  };

  if (filter.action !== undefined && filter.action !== null) {
    if (!ACTION_SET.has(filter.action)) throw fail("audit_filter_invalid", { field: "action" });
    eq("action", filter.action);
  }
  if (filter.outcome !== undefined && filter.outcome !== null) {
    if (!OUTCOME_SET.has(filter.outcome)) throw fail("audit_filter_invalid", { field: "outcome" });
    eq("outcome", filter.outcome);
  }
  if (filter.resultCode !== undefined && filter.resultCode !== null) {
    if (!RESULT_CODE_SET.has(filter.resultCode)) throw fail("audit_filter_invalid", { field: "resultCode" });
    eq("result_code", filter.resultCode);
  }
  if (filter.actor !== undefined && filter.actor !== null) {
    if (!ACTOR_SET.has(filter.actor)) throw fail("audit_filter_invalid", { field: "actor" });
    eq("actor", filter.actor);
  }
  if (filter.operationId !== undefined && filter.operationId !== null) {
    requireTechIdFilter(filter.operationId, "operationId");
    eq("operation_id", filter.operationId);
  }
  if (filter.accountSetId !== undefined && filter.accountSetId !== null) {
    if (!isTechnicalRowId(filter.accountSetId)) throw fail("audit_filter_invalid", { field: "accountSetId" });
    eq("account_set_id", filter.accountSetId);
  }
  if (filter.voucherId !== undefined && filter.voucherId !== null) {
    if (!isTechnicalRowId(filter.voucherId)) throw fail("audit_filter_invalid", { field: "voucherId" });
    eq("voucher_id", filter.voucherId);
  }
  if (filter.period !== undefined && filter.period !== null) {
    if (!isAuditPeriod(filter.period)) throw fail("audit_filter_invalid", { field: "period" });
    eq("period", filter.period);
  }
  for (const [field, column] of [["jobId", "job_id"], ["itemId", "item_id"]]) {
    if (filter[field] === undefined || filter[field] === null) continue;
    requireTechIdFilter(filter[field], field);
    eq(column, filter[field]);
  }

  let afterSeq = 0;
  if (filter.afterSeq !== undefined && filter.afterSeq !== null) {
    if (!Number.isSafeInteger(filter.afterSeq) || filter.afterSeq < 0) {
      throw fail("audit_filter_invalid", { field: "afterSeq" });
    }
    afterSeq = filter.afterSeq;
  }
  if (afterSeq > 0) {
    where.push("seq > ?");
    params.push(afterSeq);
  }

  let limit = DEFAULT_LIMIT;
  if (filter.limit !== undefined && filter.limit !== null) {
    if (!Number.isSafeInteger(filter.limit) || filter.limit < 1) {
      throw fail("audit_filter_invalid", { field: "limit" });
    }
    if (filter.limit > MAX_LIMIT) throw fail("audit_filter_invalid", { field: "limit", max: MAX_LIMIT });
    limit = filter.limit;
  }

  const sql = `SELECT ${EVENT_COLUMNS} FROM audit_events
               ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
               ORDER BY seq ASC LIMIT ?`;
  const rows = db.prepare(sql).all(...params, limit + 1);
  const hasMore = rows.length > limit;
  const events = rows.slice(0, limit).map(toEventDto);
  return {
    events,
    nextCursor: events.length ? events[events.length - 1].seq : null,
    hasMore,
  };
}

const ACTION_SET = new Set(AUDIT_ACTIONS);

const OUTCOME_SET = new Set(AUDIT_OUTCOMES);

const ACTOR_SET = new Set(AUDIT_ACTORS);

const RESULT_CODE_SET = new Set(AUDIT_RESULT_CODES);

/** 单条事件（只读）；不存在返回 null。 */
export function getAuditEvent(db, { eventId, seq } = {}) {
  assertInstalledSchema(db);
  if (typeof eventId === "string" && eventId) {
    const row = db.prepare(`SELECT ${EVENT_COLUMNS} FROM audit_events WHERE event_id=?`).get(eventId);
    return row ? toEventDto(row) : null;
  }
  if (Number.isSafeInteger(seq) && seq > 0) {
    const row = db.prepare(`SELECT ${EVENT_COLUMNS} FROM audit_events WHERE seq=?`).get(seq);
    return row ? toEventDto(row) : null;
  }
  throw fail("audit_filter_invalid", { field: "eventId" });
}

/** 只读计数（按 action / outcome 聚合；不含任何业务内容）。 */
export function auditEventStats(db) {
  assertInstalledSchema(db);
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM audit_events`).get()?.n ?? 0);
  const byAction = db.prepare(`SELECT action, COUNT(*) AS n FROM audit_events GROUP BY action ORDER BY action`)
    .all().map((r) => ({ action: r.action, count: Number(r.n) }));
  const byOutcome = db.prepare(`SELECT outcome, COUNT(*) AS n FROM audit_events GROUP BY outcome ORDER BY outcome`)
    .all().map((r) => ({ outcome: r.outcome, count: Number(r.n) }));
  return { total, byAction, byOutcome };
}

export function verifyAuditEvents(db) {
 assertInstalledSchema(db);const rows=db.prepare('SELECT * FROM audit_events ORDER BY seq').all();
 return {checked:rows.length,mismatched:rows.filter(r=>!validEvent(r)).map(r=>Number(r.seq))};
}

export function listAuditInstances(db) {assertInstalledSchema(db);return db.prepare('SELECT * FROM audit_database_instances ORDER BY created_at,instance_id').all().map(r=>({instanceId:r.instance_id,createdAt:r.created_at,parentInstanceId:r.parent_instance_id,isActive:r.is_active===1}));}

export function appendAuditEvent(){throw fail('audit_operation_protocol_required');}

export function appendDeferredFailure(){throw fail('audit_operation_protocol_required');}

export function runAuditedOperation(){throw fail('audit_operation_protocol_required');}

export { markAuditInstanceFork } from './local-backup.mjs';

function finish(db,r,spec){
 const event=terminalEvent(r,spec);
 db.prepare(event.sql).run(...event.parameters);
 const persisted=db.prepare('SELECT * FROM audit_events WHERE event_id=?').get(event.id);
 const update=terminalUpdate(r,spec,persisted);
 if(db.prepare(update.sql).run(...update.parameters).changes!==1)throw fail('audit_operation_conflict');
 return update.row;
}
