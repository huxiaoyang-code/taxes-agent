// 只读取现有结构并生成绑定参数，实际写入由持有事务的安装器或恢复流程执行。
import {randomUUID} from 'node:crypto';
import {inspectAuditSchema} from './local-audit-schema.mjs';
import {FAIL} from './local-batch-schema.mjs';

export function initialBatchInstance(db) {
  const audit=inspectAuditSchema(db);
  if(audit.state!=='not_installed'&&!audit.ok) FAIL('batch_instance_mismatch');
  return {id:randomUUID(), auditId:audit.ok?audit.activeInstanceId:null, at:new Date().toISOString()};
}

export const initialInstanceSql = "INSERT INTO local_batch_database_instances VALUES(?,NULL,?,1,?,'initial','ready',NULL,NULL)";
export function* initialBatchBindings(db,instance,at,jobId) {
  const condition=jobId===undefined?'':' WHERE id=?', args=jobId===undefined?[]:[jobId];
  for(const row of db.prepare('SELECT * FROM local_batch_jobs'+condition).all(...args)) {
    yield {sql:"INSERT INTO local_batch_job_bindings VALUES(?,?,'bound',?,?)",args:[instance,row.id,row.output_dir,at]};
  }
  const filter=jobId===undefined?'':' WHERE job_id=?';
  for(const row of db.prepare('SELECT * FROM local_batch_inputs'+filter).all(...args)) {
    yield {sql:'INSERT INTO local_batch_input_bindings VALUES(?,?,?,?,?)',args:[instance,row.input_key,row.source_path===null?'inline':'source',row.source_path,at]};
  }
}
