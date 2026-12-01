// 生成只读操作绑定。恢复调用方先验证私有凭据并传入目标实例。
import { canonicalAuditJson, auditError as fail, createOperationContext, isTechnicalRowId, auditCanonicalDigest, auditTargets } from './local-audit.mjs';
import { assertInstalledSchema, bindingOf } from './local-audit-schema.mjs';
import { assertRestoreWritable } from './local-restore-control.mjs';
export function requireV2(db){assertRestoreWritable(db);const s=assertInstalledSchema(db);if(s.version!==2)throw fail('audit_operation_protocol_required');return s;}

export function normalizeBinding(db,input,{requireScope=true,verifyRestore}={}) {
 input=JSON.parse(canonicalAuditJson(input));
 if(!input||typeof input!=='object'||Object.keys(input).sort().join(',')!=='context,request,scope')throw fail('audit_operation_invalid');
 const context=createOperationContext(input.context),scope=input.scope;
 if(verifyRestore)verifyRestore();
 if(!scope||typeof scope!=='object'||Object.keys(scope).sort().join(',')!=='kind,value')throw fail('audit_operation_invalid');
 let value=scope.value;
 if(scope.kind==='database'){if(value!==null||context.accountSetId!==undefined)throw fail('audit_operation_invalid');}
 else if(scope.kind==='account_set') {
  if(!isTechnicalRowId(value)||context.accountSetId!==value||(requireScope&&!db.prepare('SELECT 1 FROM account_sets WHERE id=?').get(value)))throw fail('audit_operation_invalid');
 }else if(scope.kind==='enterprise') {
  if(typeof value!=='string'||!value||value.length>128||/[\u0000-\u001f\u007f]/.test(value))throw fail('audit_operation_invalid');
  value=value.normalize('NFKC').trim();if(!value)throw fail('audit_operation_invalid');
  const binding=db.prepare('SELECT account_set_id FROM import_enterprise_account_sets WHERE enterprise_key=?').get(value);
  if(requireScope&&context.accountSetId!==undefined&&binding?.account_set_id!==context.accountSetId)throw fail('audit_operation_invalid');
 }else throw fail('audit_operation_invalid');
 const r={database_instance_id:(verifyRestore?assertInstalledSchema(db):requireV2(db)).activeInstanceId,operation_id:context.operationId,attempt:context.attempt,binding_version:1,action:context.action,actor:context.actor,scope_kind:scope.kind,scope_token:auditCanonicalDigest(['audit-scope-v1',scope.kind,value]),targets_json:canonicalAuditJson(auditTargets(context)),parent_operation_id:context.parentOperationId??null,parent_attempt:context.parentAttempt??null,request_digest:auditCanonicalDigest(['audit-request-v1',context.action,input.request])};
 r.binding_digest=bindingOf(r);return r;
}
