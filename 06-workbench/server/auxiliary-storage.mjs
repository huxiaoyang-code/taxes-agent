// 可选辅助核算组件；保留 v1 读取，v2 支持有符号分配；导入模块不打开或初始化数据库。
import { resolve, dirname, basename } from 'node:path';
import fs from 'node:fs';
import { assertRestoreWritable } from './local-restore-control.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { hasActiveAuditExecution, withAuditSavepoint } from './local-audit-storage.mjs';
import { storedCents } from './money.mjs';
import { quarantineConnection as unknown, auxError, AUX_DDL, assertAuxiliaryConnection, inspectAuxiliarySchema } from './auxiliary-schema.mjs';

export { AUX_TABLES, auxError, assertAuxiliaryConnection, AUX_COMPONENT_STRUCTURE, auxiliaryComponentContract, auxiliarySchemaFacts, inspectAuxiliarySchema } from './auxiliary-schema.mjs';

export const AUX_SCHEMA_VERSION = 2;

const fail = (condition, code) => { if (condition) throw auxError(code); };

export { AUX_V1_DDL, AUX_DDL } from './auxiliary-schema.mjs';

export function assertAuxiliaryReady(db) { assertAuxiliaryConnection(db); const check=inspectAuxiliarySchema(db, db.prepare('SELECT MAX(version) v FROM schema_migrations').get()?.v); fail(!check.present,'aux_not_installed'); fail(check.problems.length,'aux_structure_invalid'); }

export function assertPlainPath(file) {
 const full=resolve(file); let p=full;
 while(true) { const s=fs.lstatSync(p); fail(s.isSymbolicLink(),'aux_path_alias'); const real=fs.realpathSync.native(p); fail(real.toLowerCase()!==resolve(p).toLowerCase(),'aux_path_alias'); const parent=dirname(p); if(parent===p)break; p=parent; }
 fail(fs.statSync(full).nlink!==1,'aux_path_alias'); return full;
}

export async function ensureAuxiliarySchema(db,{dbPath,outDir}={}) {
 assertRestoreWritable(db);
 assertAuxiliaryConnection(db); fail(!dbPath || !outDir,'aux_install_paths_required'); fail(db.isTransaction,'aux_install_transaction_active');
 const path=assertPlainPath(dbPath), main=db.prepare('PRAGMA database_list').all().find(r=>r.name==='main');
 fail(!main?.file || resolve(main.file).toLowerCase()!==path.toLowerCase(),'aux_database_handle_mismatch');
 const before=fs.statSync(path,{bigint:true});
 const version=db.prepare('SELECT MAX(version) v FROM schema_migrations').get()?.v;
 fail(version!==5,'aux_core_unsupported');
 const state=inspectAuxiliarySchema(db,version);
 const LB=await import('./local-backup.mjs');
 if(state.present&&state.problems.length)throw auxError('aux_structure_invalid');
 await (await import('./local-batch-storage.mjs')).installBatchSchema(db,{dbPath:path,outDir:resolve(dirname(path),'batch-'+randomUUID())});
 if(state.present&&state.version===2) { LB.assertSupportedDatabaseConnection(db); return {status:'already_installed',version:2}; }
 try { db.exec('BEGIN IMMEDIATE'); } catch(error) { if(db.isTransaction)throw unknown(db); throw error; }
 try {
  try{LB.assertSupportedDatabaseConnection(db);}catch{fail(true,'aux_backup_failed');}
  (await import('./local-batch-storage.mjs')).assertBatchMaintenanceReady(db);
  // 写入保留锁防止已验证备份与 DDL 之间出现已提交来源变化。
  const backup=await LB.createBackup({dbPath:path,outDir}); fail(!backup.ok,'aux_backup_failed');
  const verified=await LB.verifyBackup({backupDir:backup.backupDir});
  fail(!verified.ok || verified.status!=='ok' || verified.summary.snapshotSha256!==backup.backupMeta.snapshotSha256 || verified.manifest.source.file!==basename(path) || verified.manifest.structure.schemaVersion!==5,'aux_backup_invalid');
  try {if(!state.present)LB.assertInstallableComponentSet(verified.manifest,'auxiliary');else fail(verified.manifest.components.find(c=>c.name==='auxiliary')?.version!==1,'aux_component_unsupported');} catch {fail(true,'aux_component_unsupported');}
  LB.assertBackupSourceConnection(db,verified.manifest);
  const after=fs.statSync(assertPlainPath(path),{bigint:true}); fail(before.dev!==after.dev||before.ino!==after.ino,'aux_database_replaced');
  if(state.present) {
   // 同一写事务内重建受影响的两张表；旧 ID、迁移记录和分配原值不变。
   const allocationRows=db.prepare('SELECT * FROM aux_allocations ORDER BY id').all(), migrations=db.prepare('SELECT * FROM aux_component_migrations ORDER BY version').all();
   const sequence=db.prepare("SELECT seq FROM sqlite_sequence WHERE name='aux_allocations'").get()?.seq;
   for(const object of state.objects.filter(o=>o.type==='trigger'))db.exec(`DROP TRIGGER ${object.name}`);
   db.exec('DROP TABLE aux_allocations');db.exec('DROP TABLE aux_component_migrations');
   for(const sql of AUX_DDL.filter(sql=>/^CREATE TABLE (aux_allocations|aux_component_migrations) /.test(sql)||/^CREATE INDEX idx_aux_/.test(sql)))db.exec(sql);
   const insert=db.prepare('INSERT INTO aux_allocations(id,account_set_id,code,entry_id,opening_code,project_id,department_id,party_id,debit_cents,credit_cents) VALUES(?,?,?,?,?,?,?,?,?,?)');
   for(const row of allocationRows)insert.run(row.id,row.account_set_id,row.code,row.entry_id,row.opening_code,row.project_id,row.department_id,row.party_id,row.debit_cents,row.credit_cents);
   if(sequence!==undefined){db.prepare("DELETE FROM sqlite_sequence WHERE name='aux_allocations'").run();db.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)').run('aux_allocations',sequence);}
   for(const row of migrations)db.prepare('INSERT INTO aux_component_migrations VALUES(?,?,?,?)').run(row.version,row.applied_at,row.backup_sha256,row.backup_bytes);
   for(const sql of AUX_DDL.filter(sql=>sql.startsWith('CREATE TRIGGER ')))db.exec(sql);
  }else for(const sql of AUX_DDL) db.exec(sql);
  db.prepare('INSERT INTO aux_component_migrations VALUES(2,?,?,?)').run(new Date().toISOString(),backup.backupMeta.snapshotSha256,backup.backupMeta.snapshotBytes);
  assertAuxiliaryReady(db); db.exec('COMMIT'); return {status:state.present?'upgraded':'installed',version:2,backupDir:backup.backupDir};
 } catch(error) {
  try { if(db.isTransaction) db.exec('ROLLBACK'); else throw unknown(db); } catch { throw unknown(db); }
  throw error;
 }
}

export function auxTransaction(db,fn) {
 assertRestoreWritable(db);
 assertAuxiliaryConnection(db);
 if(hasActiveAuditExecution(db)) {const result=withAuditSavepoint(db,fn);return result&&typeof result==='object'?{...result,durability:'committed'}:result;}
 if(db.isTransaction)throw auxError('audit_transaction_conflict');
 const nested=db.isTransaction, name=`aux_${randomUUID().replaceAll('-','')}`;
 try { db.exec(nested?`SAVEPOINT ${name}`:'BEGIN IMMEDIATE'); } catch(error) { if(nested||db.isTransaction)throw unknown(db); throw error; }
 try { const result=fn(); db.exec(nested?`RELEASE ${name}`:'COMMIT'); return result && typeof result==='object' ? {...result, ...(nested && result.status==='applied'?{status:'staged'}:{}), durability:nested?'pending_outer_commit':'committed'} : result; }
 catch(error) { try { if(nested) db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`); else if(db.isTransaction) db.exec('ROLLBACK'); else throw unknown(db); } catch { throw unknown(db); } throw error; }
}

// 分配保留原借贷栏及符号：逐项同号，合计不能越过来源金额。
export function signedAllocationFits(target, parts) {
 const values=parts.map(BigInt), t=BigInt(target), total=values.reduce((a,b)=>a+b,0n);
 return values.every(v=>v===0n||(t!==0n&&(v<0n)===(t<0n))) && (t>=0n?total>=0n&&total<=t:total<=0n&&total>=t);
}

export const auxFingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** 只有显式配置的辅助核算要求才可以阻塞期间封账。 */
export function auxiliaryCompletenessStep(db,setId,period) {
 assertAuxiliaryConnection(db); if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='aux_requirements'").get()) return null;
 assertAuxiliaryReady(db);
 const requirements=db.prepare('SELECT * FROM aux_requirements WHERE account_set_id=?').all(setId); if(!requirements.length)return null;
 let missing=0, inactive=0;
 for(const req of requirements) {
  const wanted=['project','department','party'].filter(d=>req[d]===1); if(!wanted.length)continue;
  const entries=db.prepare("SELECT e.* FROM voucher_entries e JOIN vouchers v ON v.id=e.voucher_id WHERE v.account_set_id=? AND v.period<=? AND v.status='posted' AND e.code=?").all(setId,period,req.code);
  for(const entry of entries) {
   const parts=db.prepare('SELECT * FROM aux_allocations WHERE entry_id=?').all(entry.id);
   for(const dim of wanted) {
    const assigned=parts.filter(p=>p[dim+'_id']!==null).reduce((s,p)=>s+BigInt(p.debit_cents)+BigInt(p.credit_cents),0n);
    if(assigned!==storedCents(entry.debit)+storedCents(entry.credit))missing++;
   }
  }
  const opening=db.prepare('SELECT * FROM opening_balances WHERE account_set_id=? AND code=?').get(setId,req.code);
  if(opening) { const parts=db.prepare('SELECT * FROM aux_allocations WHERE account_set_id=? AND opening_code=?').all(setId,req.code);
   for(const dim of wanted) { const assigned=parts.filter(p=>p[dim+'_id']!==null).reduce((s,p)=>s+BigInt(p.debit_cents)-BigInt(p.credit_cents),0n); if(assigned!==storedCents(opening.debit)-storedCents(opening.credit)||parts.some(p=>p[dim+'_id']===null))missing++; }
  }
  for(const dim of wanted) inactive+=db.prepare(`SELECT COUNT(*) n FROM aux_allocations a JOIN aux_entities d ON d.id=a.${dim}_id LEFT JOIN voucher_entries e ON e.id=a.entry_id LEFT JOIN vouchers v ON v.id=e.voucher_id WHERE a.account_set_id=? AND a.code=? AND d.active=0 AND (a.entry_id IS NULL OR (v.status='posted' AND v.period<=?))`).get(setId,req.code,period).n;
 }
 const blocking=missing||inactive?[{code:'auxiliary_incomplete',message:'必需辅助维度存在未分配或停用引用',details:{missing,inactive}}]:[];
 return {id:'auxiliary',title:'辅助核算完整性',status:blocking.length?'blocked':'ok',blocking};
}
