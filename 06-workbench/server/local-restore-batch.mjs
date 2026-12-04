// 显式恢复意图及路径绑定，不使用默认数据库、不接收回调或 SQL 输入。
export { readRestorePlanFile, validateRestorePlan, restorePlanRequirements, restoredArtifactPresent } from './local-restore-plan.mjs';

export async function checkRestoreBatch(args={}) {
 const LB=await import('./local-backup.mjs');return LB.checkRestoreTarget(args);
}

export async function activateRestoreBatch(args={}) {
 const LB=await import('./local-backup.mjs');return LB.activateRestoreTarget(args);
}
