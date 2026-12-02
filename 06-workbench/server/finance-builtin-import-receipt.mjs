import { lstat, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { currentFinanceCall } from './finance-call-context.mjs';
import { readFinanceCall } from './finance-call-chain.mjs';
import { canonicalEnterpriseKey } from './enterprise-identity.mjs';
import { getAccountSetEnterprise, getBatch } from './import-storage.mjs';
import { restorePathKey } from './local-restore-control.mjs';
import { readWorkspaceDatabaseBinding } from './workspace-database-identity.mjs';

function samePath(path, expected) {
  return typeof path === 'string' && isAbsolute(path) && restorePathKey(path) === restorePathKey(expected);
}

function priorOperation(db, instanceId, operationId) {
  return db.prepare(`SELECT state, prepared_at, finished_at, terminal_event_id, receipt_json FROM audit_operations
    WHERE database_instance_id=? AND operation_id=? AND attempt=1 AND action IN ('import.create','import.append')
      AND state IN ('succeeded','no_change')`).get(instanceId, operationId);
}

// 旧版的调用开始记录只记配置路径。限原工作区默认记录目录，核对原调用时间内
// 已登记的实际物理文件与库实例；复制库、重新登记的工作区和来源无法定位的记录均待核。
async function legacyFileMatches(workspace, auditDir, target, preparedAt) {
  if (!samePath(auditDir, join(workspace,'finance-call-records'))) return false;
  const pin = readWorkspaceDatabaseBinding(workspace, target.databasePath);
  if (pin?.instanceId !== target.instanceId || pin.dev !== target.dev || pin.ino !== target.ino) return false;
  const stat = await lstat(join(workspace,'.finance','database-binding','identity.json'));
  return Math.floor(Math.max(stat.ctimeMs, stat.birthtimeMs, stat.mtimeMs)) <= Date.parse(preparedAt);
}

function requestContent(input) {
  const {operationId, ...content} = input;
  return content;
}

async function originalImportProjection(call, workspace, target, operation) {
  const receipt = JSON.parse(operation.receipt_json);
  const current = await readFinanceCall({auditDir:call.auditDir, callId:call.callId});
  const cutoff = operation.prepared_at.replace(/[-:.]/g, '');
  const entries = await readdir(call.auditDir, {withFileTypes:true});
  const callIds = entries.filter(entry => entry.isDirectory() && /^\d{8}T\d{9}Z_[a-f0-9-]{36}$/.test(entry.name)
    && entry.name.split('_')[0] <= cutoff && entry.name !== call.callId).map(entry => entry.name).sort().reverse();
  for (const callId of callIds) {
    try {
      // 仅重试既有终态时查找原调用。普通记录只读结束标记，命中才验完整输入与回执。
      const path = join(call.auditDir, callId, 'end.json'), stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
      const end = JSON.parse(await readFile(path, 'utf8'));
      if (end.nativeOperationId !== receipt.operationId || end.status !== 'returned' || end.finishedAt < operation.finished_at) continue;
      const record = await readFinanceCall({auditDir:call.auditDir, callId});
      if (record.integrity !== 'verified' || record.sourceCurrentness !== 'unchanged' ||
          record.tool !== 'book_import_incremental' || !record.end.executionCompleted ||
          record.end.nativeOperationId !== receipt.operationId || record.end.status !== 'returned' ||
          record.begin.startedAt > operation.prepared_at || record.end.finishedAt < operation.finished_at ||
          !samePath(record.begin.configuredTarget?.databasePath, target.databasePath) ||
          record.output?.ok !== true || record.output.operation !== 'book_import_incremental' ||
          record.output.accountSetId !== receipt.targets.accountSetId ||
          !isDeepStrictEqual(requestContent(current.input), requestContent(record.input))) continue;
      const proof = record.end.metadata?.importCommitFile;
      const matches = proof ? proof.eventId === receipt.eventId && proof.resultDigest === receipt.resultDigest &&
        proof.instanceId === target.instanceId && proof.dev === target.dev && proof.ino === target.ino &&
        samePath(proof.databasePath, target.databasePath) : await legacyFileMatches(workspace, call.auditDir, target, operation.prepared_at);
      if (matches) return record.output.projection;
    } catch { /* 一份未完成或已变化的同号调用不能证明原提交。 */ }
  }
  return null;
}

export async function withBuiltinImportReceipt(db, {workspace, operationId, input, verify}, run) {
  const target = verify(), call = currentFinanceCall();
  if (!call) return run();
  const prior = priorOperation(db, target.instanceId, operationId);
  let projection;
  if (prior) {
    try {
      const accountSetId = JSON.parse(prior.receipt_json).targets.accountSetId;
      const enterpriseKey = canonicalEnterpriseKey(input.source?.enterpriseKey ?? input.source?.enterprise_key);
      const batch = getBatch(db, String(input.batchId ?? input.batch_id).trim());
      if (batch?.status === 'completed' && batch.account_set_id === accountSetId && batch.enterprise_key === enterpriseKey &&
          getAccountSetEnterprise(db, accountSetId)?.enterprise_key === enterpriseKey) {
        projection = await originalImportProjection(call, workspace, target, prior);
      }
    }
    catch { /* 协调器保留原成功状态，并提示核对缺失的证据。 */ }
  }
  const result = await run({verifyImportReplay(receipt) {
    verify();
    return prior?.terminal_event_id === receipt.eventId ? projection : null;
  }});
  if (!prior && result?.ok) {
    const saved = priorOperation(db, target.instanceId, operationId);
    if (saved) {
      const receipt = JSON.parse(saved.receipt_json);
      call.metadata.importCommitFile = {databasePath:target.databasePath, instanceId:target.instanceId,
        dev:target.dev, ino:target.ino, eventId:receipt.eventId, resultDigest:receipt.resultDigest};
    }
  }
  return result;
}
