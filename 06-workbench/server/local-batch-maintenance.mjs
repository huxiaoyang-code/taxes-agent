// 安装组件前核验批量结构、活动锁和运行阶段。
import { assertRestoreWritable } from './local-restore-control.mjs';
import { FAIL, positive, isFiniteInt, inspectBatchSchema, assertBatchSchema } from './local-batch-schema.mjs';
export function assertBatchMaintenance(db,state) {
 if(state.state==='not_installed')return;
 const locks=db.prepare('SELECT * FROM local_batch_locks').all();
 for(const lock of locks)if(!positive(lock.pid)||isProcessAlive(lock.pid)!==false)FAIL('batch_owner_active');
 for(const stage of db.prepare("SELECT owner_instance FROM local_batch_stages WHERE status='running'").all()){
  const matching=locks.filter(l=>l.owner_instance===stage.owner_instance);if(!matching.length||matching.some(l=>!positive(l.pid)||isProcessAlive(l.pid)!==false))FAIL('batch_owner_active');
 }
}

export function assertBatchMaintenanceReady(db) {
 assertRestoreWritable(db);
 const state=inspectBatchSchema(db);if(state.state!=='not_installed')assertBatchSchema(db);assertBatchMaintenance(db,state);
}

export function isProcessAlive(pid) {
  if (!isFiniteInt(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    return null; // EPERM / 平台不确定：保守失败
  }
}
