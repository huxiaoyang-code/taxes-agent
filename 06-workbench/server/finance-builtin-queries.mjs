import { dirname, isAbsolute } from 'node:path';
import { Worker } from 'node:worker_threads';
import { annotateFinanceCall } from './finance-call-context.mjs';
import { isBuiltinLedgerQuery } from './query-view-contract.mjs';
import { checkWorkbenchBinding } from './workbench-endpoint-binding.mjs';
import { withBuiltinReadDatabase } from './finance-builtin-context.mjs';
import { callModelTool, MODEL_ADAPTER_VERSION } from './finance-model-adapter.mjs';
import { financeModelEntry } from './finance-model-entry.mjs';
import { safeErrorProjection } from './finance-output-policy.mjs';
import { currentRequestMetadata, extractOperationMetadata, withRequestMetadata } from './local-audit-coordinator.mjs';

const failure = code => Object.assign(new Error(code), {code});

function readInWorker(name, args, options, operationId) {
  const worker = new Worker(new URL('./finance-builtin-query-worker.mjs', import.meta.url), {
    env:{...process.env, WORKBENCH_DATABASE_MODE:'readonly', WORKBENCH_DATA_DIR:dirname(process.env.FINANCE_DATABASE_PATH)},
    workerData:{name,args,options,operationId}, execArgv:[], stdout:true, stderr:true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  return new Promise((resolve, reject) => {
    let reply;
    worker.once('message', message => { reply = message; });
    worker.once('error', () => reject(failure('finance_target_unavailable')));
    worker.once('exit', code => {
      if (code !== 0 || !reply) reject(failure('finance_target_unavailable'));
      else resolve(reply);
    });
  });
}

export async function callBuiltinFinanceQuery(name, args, {expectedScope, apiBase, workspace, requestLength}) {
  if (!isBuiltinLedgerQuery(name)) throw failure('model_tool_unknown');
  const operationId = Object.getOwnPropertyDescriptor(args, 'operationId')?.value;
  return withRequestMetadata({actor:'mcp', operationId, explicit:operationId !== undefined}, async () => {
    const nativeId = currentRequestMetadata().operationId;
    annotateFinanceCall({nativeOperationId:nativeId});
    if ((requestLength ?? JSON.stringify(args).length) > 5_000_000) throw failure('body_too_large');
    const databasePath = process.env.FINANCE_DATABASE_PATH;
    if (apiBase !== undefined) await checkWorkbenchBinding(apiBase, databasePath);
    if (!databasePath || !isAbsolute(databasePath)) throw failure('finance_target_database_required');
    const options = {expectedScope, apiBase, workspace};
    let databaseError, opened = false;
    async function executeRaw(tool, normalized) {
      opened = true;
      let reply;
      try { reply = await readInWorker(tool, normalized, options, nativeId); }
      catch { reply = {databaseError:'finance_target_unavailable'}; }
      if (reply.databaseError) {
        databaseError = failure(reply.databaseError);
        throw databaseError;
      }
      if (reply.domainError) throw failure(reply.domainError);
      return reply.value;
    }

    let payload, result;
    try { ({payload} = extractOperationMetadata(args, {actor:'mcp'})); }
    catch (error) {
      result = {...safeErrorProjection(error, {operation:name}), adapter:MODEL_ADAPTER_VERSION, channel:'model', rawValuesIncluded:false};
    }
    if (!result) result = await callModelTool(name, payload, {executeRaw, policy:financeModelEntry.policy});
    if (databaseError) throw databaseError;
    // 投影可能在执行 SQL 前就拒绝参数。与原入口一致，仍先核实目标账库，再给出该业务错误。
    if (!opened) await withBuiltinReadDatabase(args, options, () => {});
    return result;
  });
}
