// 生成终态事件和回执的 SQL 绑定，事务与写入权限由调用方持有。
import {
  normalizeAuditEvent, serverEventFields, auditV2DedupeKey, AUDIT_TARGET_FIELDS,
  auditV2EventDigest, auditResultDigest, canonicalAuditJson
} from './local-audit.mjs';
import {receiptFor} from './local-audit-schema.mjs';

const columns = [
  'event_id','dedupe_key','database_instance_id','occurred_at','action','outcome','result_code',
  'reason_code','actor','operation_id','parent_operation_id','attempt','account_set_id','voucher_id',
  'period','job_id','item_id','stage_id','correlation','content_digest','event_format_version'
];
const insertEvent = `INSERT INTO audit_events(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`;
const finishPending = `UPDATE audit_operations SET state=?,terminal_event_id=?,receipt_json=?,finished_at=?
 WHERE database_instance_id=? AND operation_id=? AND attempt=? AND state='pending'`;

export function terminalEvent(row, spec) {
  const event = normalizeAuditEvent({
    ...spec.targets, action:row.action, actor:row.actor, operationId:row.operation_id,
    parentOperationId:row.parent_operation_id, attempt:row.attempt, outcome:spec.state,
    resultCode:spec.resultCode, reasonCode:spec.reasonCode
  }, null, serverEventFields(row.database_instance_id));
  const parameters = [
    event.eventId, auditV2DedupeKey(event), event.databaseInstanceId, event.occurredAt,
    event.action, event.outcome, event.resultCode, event.reasonCode, event.actor, event.operationId,
    event.parentOperationId, event.attempt, ...AUDIT_TARGET_FIELDS.map(key => event[key] ?? null),
    auditV2EventDigest(event), 2
  ];
  return {id:event.eventId, sql:insertEvent, parameters};
}

export function terminalUpdate(row, spec, event) {
  const updated = {...row, state:spec.state};
  const result = Object.hasOwn(spec,'resultDigest') ? spec : {resultRefs:[],resultDigest:auditResultDigest(undefined)};
  const receipt = canonicalAuditJson(receiptFor(updated, event, spec.targets, result));
  return {
    row:{...updated, receipt_json:receipt}, sql:finishPending,
    parameters:[spec.state,event.event_id,receipt,event.occurred_at,row.database_instance_id,row.operation_id,row.attempt]
  };
}
