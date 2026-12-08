import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { getAccountSetEnterprise } from './import-storage.mjs';
import { auditCanonicalDigest, correlationToken, isAuditPeriod, isTechnicalRowId } from './local-audit.mjs';
import { prepareOperation, executePreparedOperation } from './local-audit-storage.mjs';
import { batchReportRowsValid, batchTech, canonicalJson, sha256 } from './local-batch-schema.mjs';
import {
  batchError, effectiveOutputRoot, getItem, getJob, readBatchInstance, stageAuditOperationId, verifyCurrentReportRows, withReadSnapshot,
} from './local-batch-storage.mjs';
import { assertRestoreWritable, plainRestorePath } from './local-restore-control.mjs';

const WITHDRAWAL = 'batch-report-set-withdrawal/1';
const LINEAGE = `WITH RECURSIVE lineage(id,parent,audit_id) AS (
  SELECT instance_id,parent_instance_id,audit_instance_id FROM local_batch_database_instances WHERE instance_id=?
  UNION ALL SELECT b.instance_id,b.parent_instance_id,b.audit_instance_id
    FROM local_batch_database_instances b JOIN lineage l ON b.instance_id=l.parent
)`;

function validateScope(db, { accountSetId, period }) {
  if (!isTechnicalRowId(accountSetId) || !isAuditPeriod(period)
      || !db.prepare('SELECT 1 FROM account_sets WHERE id=?').get(accountSetId)) {
    throw batchError('report_set_scope_invalid');
  }
}

// 一个版本只含单次清单中同一企业、同一期间的全部报表。未完工的作业还没有发布整套。
function completedSets(db, { accountSetId, period }, instance) {
  // 同一原件恢复检查点时 finished_at 会更新。按每个阶段首次真正发布时的回执确定整套版本顺序。
  // 早于分阶段审计的存量检查点没有发布事件，仍按已有完成时间读取。
  const audited = Boolean(instance.audit_instance_id);
  const firstPublication = audited ? `${LINEAGE}, first_publications AS (
    SELECT e.job_id,e.item_id,e.stage_id,MIN(e.seq) AS seq
    FROM audit_events e WHERE e.database_instance_id IN (SELECT audit_id FROM lineage)
      AND e.action='batch.stage' AND e.outcome='succeeded' AND e.actor='batch' AND e.account_set_id=? AND e.period=?
      AND (e.operation_id GLOB 'stage:'||e.stage_id||':[0-9]*.report-published'
        OR e.operation_id GLOB 'stage:'||e.stage_id||':[0-9]*.report-recover')
    GROUP BY e.job_id,e.item_id,e.stage_id
  ),` : 'WITH';
  return db.prepare(`
    ${firstPublication} report_sets AS (
    SELECT i.job_id AS jobId, i.id AS itemId, j.job_key AS jobKey, j.manifest_hash AS manifestHash,
           MAX(s.finished_at) AS checkpointAt, MAX(a.id) AS lastArtifact,
           ${audited ? 'MAX(p.seq)' : 'NULL'} AS completionSeq
    FROM local_batch_items i JOIN local_batch_jobs j ON j.id=i.job_id
    JOIN local_batch_stages s ON s.item_id=i.id
    LEFT JOIN local_batch_artifacts a ON a.item_id=i.id AND a.period=s.period AND a.stage_key=s.stage_key
    ${audited ? `LEFT JOIN first_publications p ON p.job_id=CAST(j.id AS TEXT) AND p.item_id=CAST(i.id AS TEXT)
        AND p.stage_id=CAST(s.id AS TEXT)` : ''}
    WHERE i.account_set_id=? AND s.period=? AND s.stage_key LIKE 'report:%'
    GROUP BY i.id
    HAVING COUNT(*)=SUM(CASE WHEN s.status='succeeded' OR a.status='published'
      ${audited ? 'OR p.seq IS NOT NULL' : ''} THEN 1 ELSE 0 END)
    )
    SELECT r.*, ${audited ? 'COALESCE(e.occurred_at,r.checkpointAt)' : 'r.checkpointAt'} AS completedAt FROM report_sets r
    ${audited ? 'LEFT JOIN audit_events e ON e.seq=r.completionSeq' : ''}
    ORDER BY r.completionSeq DESC, completedAt DESC, r.lastArtifact DESC, r.itemId DESC
  `).all(...(audited ? [instance.instance_id, accountSetId, period] : []), accountSetId, period);
}

function withdrawalRequest(scope, version) {
  return { kind: WITHDRAWAL, accountSetId: scope.accountSetId, period: scope.period,
    jobKey: version.jobKey, itemId: version.itemId, manifestHash: version.manifestHash };
}

function withdrawnSets(db, scope, instance, versions) {
  const withdrawn = new Set();
  if (!versions.length || !instance.audit_instance_id
      || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='audit_operations'").get()) return withdrawn;
  // 恢复到新库时继承备份时点已经提交的撤回。新实例的后续选择仅留在自己的库中。
  const rows = db.prepare(`
    ${LINEAGE}
    SELECT e.job_id,e.item_id,e.correlation,o.request_digest FROM audit_events e
    JOIN audit_operations o ON o.terminal_event_id=e.event_id
    WHERE e.database_instance_id IN (SELECT audit_id FROM lineage) AND e.account_set_id=? AND e.period=?
      AND e.action='batch.job' AND e.outcome='succeeded' AND e.actor='cli'
      AND e.operation_id GLOB 'reports-undo:*' AND o.state='succeeded'
  `).all(instance.instance_id, scope.accountSetId, scope.period);
  const byItem = new Map(versions.map(version => [String(version.itemId), version]));
  for (const row of rows) {
    const version = byItem.get(row.item_id);
    // 已撤回的原作业可能后来复核失败。该已收回的版本本身无需再参与选择。
    if (!version) continue;
    const digest = auditCanonicalDigest(['audit-request-v1', 'batch.job', withdrawalRequest(scope, version)]);
    if (row.job_id !== String(version.jobId) || row.request_digest !== digest || row.correlation !== correlationToken(WITHDRAWAL, digest)) {
      throw batchError('report_set_archive_invalid');
    }
    withdrawn.add(version.itemId);
  }
  return withdrawn;
}

function verifyFile(root, artifact) {
  // relative_path 已由 verifyCurrentReportRows 与清单推导的精确路径核对。再验证实际打开文件及其父目录。
  const path = resolve(root, artifact.relative_path);
  let fd;
  try {
    const before = plainRestorePath(path);
    fd = openSync(path, 'r');
    const stat = fstatSync(fd, { bigint: true });
    if (String(stat.dev) !== before.dev || String(stat.ino) !== before.ino || stat.nlink !== 1n
        || !stat.isFile() || stat.size !== BigInt(artifact.bytes)) throw Error();
    const chunk = Buffer.allocUnsafe(Math.min(65536, artifact.bytes));
    const digest = createHash('sha256');
    for (let remaining = artifact.bytes; remaining > 0;) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, remaining));
      if (!count) throw Error();
      digest.update(chunk.subarray(0, count));
      remaining -= count;
    }
    const end = fstatSync(fd, { bigint: true });
    const after = plainRestorePath(path);
    if (after.dev !== before.dev || after.ino !== before.ino || end.size !== stat.size || end.mtimeNs !== stat.mtimeNs
        || end.ctimeNs !== stat.ctimeNs || digest.digest('hex') !== artifact.bytes_hash) throw Error();
  } catch {
    throw batchError('report_set_archive_invalid', { relativePath: artifact.relative_path });
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return { kind: artifact.kind, format: artifact.format, code: artifact.account_code, relativePath: artifact.relative_path,
    path, bytes: artifact.bytes, bytesHash: artifact.bytes_hash };
}

// resume 发现今天的账已变化，会给当时成功的检查点追加 verificationFailure。
// 历史版本只认该次发布的终态回执，并按成功检查点的原合同重新核对留存的证据。
function archivedAfterReview(db, { job, item, stage, snapshot, artifact }) {
  const evidence = JSON.parse(stage.evidence_json);
  const awaitingReview = stage.status === 'needs_review' && ['evidence_changed', 'report_snapshot_changed'].includes(stage.error_code);
  const awaitingRetry = stage.status === 'pending' && stage.error_code === null;
  if ((!awaitingReview && !awaitingRetry) || evidence.verificationFailure !== 'report_evidence_changed'
      || evidence.accountSetId !== item.account_set_id || evidence.businessHash !== snapshot.business_hash) return false;
  const spec = JSON.parse(stage.spec_json);
  const inputHash = sha256(canonicalJson({ dtoHash: snapshot.dto_hash, businessHash: snapshot.business_hash,
    format: spec.format, code: spec.code ?? null }));
  if (inputHash !== stage.input_hash || (spec.format === 'csv' && snapshot.csv_hash !== artifact.bytes_hash)) return false;
  for (const [column, field] of [['worker_thread_id', 'workerThreadId'], ['render_started', 'renderStarted'], ['render_finished', 'renderFinished']]) {
    if (evidence[field] !== undefined && evidence[field] !== artifact[column]) return false;
  }
  const archived = { ...stage, status: 'succeeded' };
  if (!batchReportRowsValid(db, { jobMap: new Map([[job.id, job]]), itemMap: new Map([[item.id, item]]),
    actualStages: [archived], expectedStages: new Map([[`${item.id}:${stage.period}:${stage.stage_key}`, { spec }]]),
    snapshotRows: [snapshot], artifactRows: [artifact] })) return false;
  const id = stageAuditOperationId(stage);
  const instance = db.prepare('SELECT instance_id,audit_instance_id FROM local_batch_database_instances WHERE is_active=1').get();
  if (!instance?.audit_instance_id || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='audit_operations'").get()) return false;
  const receipt = db.prepare(`${LINEAGE}
    SELECT 1 FROM audit_events e JOIN audit_operations o ON o.terminal_event_id=e.event_id
    WHERE e.database_instance_id IN (SELECT audit_id FROM lineage) AND e.action='batch.stage' AND e.actor='batch'
      AND e.outcome='succeeded' AND o.state='succeeded' AND e.account_set_id=? AND e.period=?
      AND e.job_id=? AND e.item_id=? AND e.stage_id=? AND e.operation_id IN (?,?)`).get(
    instance.instance_id, item.account_set_id, stage.period, String(job.id), String(item.id), String(stage.id),
    id + '.report-published', id + '.report-recover');
  return Boolean(receipt);
}

function materialize(db, scope, version) {
  if (!version) return null;
  const job = getJob(db, version.jobId);
  const item = getItem(db, version.itemId);
  const plan = JSON.parse(job.manifest_json).items.find(entry => entry.itemKey === item.item_key);
  const reports = plan?.periods.find(entry => entry.period === scope.period)?.reports;
  if (!reports?.length || plan.source.enterpriseKey !== item.enterprise_key
      || (plan.accountSetId != null && plan.accountSetId !== scope.accountSetId)
      || getAccountSetEnterprise(db, scope.accountSetId)?.enterprise_key !== item.enterprise_key) {
    throw batchError('report_set_archive_invalid');
  }
  let root;
  try {
    root = effectiveOutputRoot(db, job);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'restore_target_binding_mismatch'].includes(error.code)) {
      throw batchError('report_set_archive_invalid');
    }
    throw error;
  }
  const stages = db.prepare(`SELECT * FROM local_batch_stages WHERE item_id=? AND period=?
    AND stage_key LIKE 'report:%' ORDER BY stage_order,id`).all(item.id, scope.period);
  const expected = reports.flatMap(report => report.formats.map(format => [report.kind, report.code ?? null, format]));
  if (stages.length !== expected.length) throw batchError('report_set_archive_invalid');
  let businessHash;
  const files = stages.map(stage => {
    const proof = verifyCurrentReportRows(db, { job, item, stage });
    if (!proof.ok || proof.artifact?.status !== 'published' || (stage.status !== 'succeeded' && !archivedAfterReview(db, proof))
        || !stage.finished_at || new Date(stage.finished_at).toJSON() !== stage.finished_at) throw batchError('report_set_archive_invalid');
    const artifact = proof.artifact;
    const index = expected.findIndex(([kind, code, format]) => artifact.kind === kind && artifact.account_code === code && artifact.format === format);
    if (index < 0 || (businessHash !== undefined && businessHash !== proof.snapshot.business_hash)) throw batchError('report_set_archive_invalid');
    expected.splice(index, 1);
    businessHash = proof.snapshot.business_hash;
    const file = verifyFile(root, artifact);
    const {traceVersion}=JSON.parse(proof.snapshot.dto_json);
    return traceVersion ? {...file,traceVersion} : file;
  });
  return { jobKey: job.job_key, itemKey: item.item_key, completedAt: version.completedAt, businessHash, files };
}

function selection(db, scope, instance) {
  const versions = completedSets(db, scope, instance);
  const withdrawn = withdrawnSets(db, scope, instance, versions);
  return { versions, withdrawn, active: versions.filter(version => !withdrawn.has(version.itemId)) };
}

function readScope(db, scope) {
  validateScope(db, scope);
  assertRestoreWritable(db);
  const instance = readBatchInstance(db);
  if (instance.write_state !== 'ready') throw batchError('batch_not_ready');
  return { instance, ...selection(db, scope, instance) };
}

export function currentReportSet(db, { accountSetId, period }) {
  const scope = { accountSetId, period };
  return withReadSnapshot(db, () => ({ ...scope, current: materialize(db, scope, readScope(db, scope).active[0]) }));
}

export function rollbackReportSet(db, { accountSetId, period, jobKey }) {
  const scope = { accountSetId, period };
  if (!batchTech(jobKey)) throw batchError('report_set_scope_invalid');
  const initial = withReadSnapshot(db, () => {
    const state = readScope(db, scope);
    const target = state.versions.find(version => version.jobKey === jobKey);
    if (!target) throw batchError('report_set_not_current');
    if (state.withdrawn.has(target.itemId)) {
      return { replay: { ...scope, rolledBack: false, alreadyRolledBack: true, current: materialize(db, scope, state.active[0]) } };
    }
    if (state.active[0]?.itemId !== target.itemId) throw batchError('report_set_not_current');
    return { instance: state.instance, target };
  });
  if (initial.replay) return initial.replay;
  const { instance, target } = initial;
  const request = withdrawalRequest(scope, target);
  const digest = auditCanonicalDigest(['audit-request-v1', 'batch.job', request]);
  const context = { operationId: 'reports-undo:' + randomUUID(), actor: 'cli', action: 'batch.job',
    accountSetId, period, jobId: String(target.jobId), itemId: String(target.itemId), correlation: correlationToken(WITHDRAWAL, digest) };
  const admission = prepareOperation(db, { request, scope: { kind: 'account_set', value: accountSetId }, context });
  if (!admission.authorization) throw batchError(admission.code);
  let answer, failure;
  // 发布提交与撤回共用 SQLite 写事务序列。只有成功终态的回执才撤回该版本，崩溃留下的 pending 不生效。
  const result = executePreparedOperation(db, admission.authorization, () => {
    try {
      const currentInstance = db.prepare('SELECT * FROM local_batch_database_instances WHERE is_active=1').get();
      if (currentInstance?.instance_id !== instance.instance_id) throw batchError('batch_instance_mismatch');
      const state = selection(db, scope, currentInstance);
      const replay = state.withdrawn.has(target.itemId);
      if (!replay) {
        if (state.active[0]?.itemId !== target.itemId) throw batchError('report_set_not_current');
        materialize(db, scope, state.active[0]);
      }
      answer = { ...scope, rolledBack: !replay, alreadyRolledBack: replay, current: materialize(db, scope, state.active[replay ? 0 : 1]) };
      return { state: replay ? 'no_change' : 'succeeded', resultCode: replay ? 'no_change' : 'batch_job_succeeded' };
    } catch (error) {
      failure = error;
      throw error;
    }
  });
  if (!result.ok) throw (result.durability === 'committed' && failure) || batchError(result.code);
  return answer;
}
