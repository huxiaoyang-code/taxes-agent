import { spawn } from 'node:child_process';
import { startProcessTrace, writeProcessTrace } from './process-trace.mjs';

const knownDiagnostics = [
  [/\bFATAL ERROR:/, 'node_fatal_error'],
  [/\bERR_MODULE_NOT_FOUND\b/, 'node_module_not_found'],
  [/\bhost_business_(?:binding_required|binding_mismatch|file_missing|scope_mismatch)\b/, 'host_binding_error'],
];

export async function runSupervisedStdio(serverPath, env = process.env) {
  const trace = startProcessTrace(env);
  if (!trace) return null;
  const {directory, ...start} = trace;
  writeProcessTrace(trace, 'start.json', start);
  const child = spawn(process.execPath, [...process.execArgv, serverPath], {
    env:{...env, FINANCE_MCP_TRACE_DIRECTORY:directory}, windowsHide:true, stdio:['inherit', 'inherit', 'pipe'],
  });
  writeProcessTrace(trace, 'child.json', {pid:child.pid ?? null});
  // 透传原 stderr 给宿主。本机持久化只记计数和固定分类，避免保存异常中可能带有的原始值。
  let stderrBytes = 0, stderrPrefix = Buffer.alloc(0);
  child.stderr.on('data', data=>{
    stderrBytes += data.length;
    if (stderrPrefix.length < 8192) stderrPrefix = Buffer.concat([stderrPrefix, data.subarray(0, 8192 - stderrPrefix.length)]);
  });
  child.stderr.pipe(process.stderr, {end:false});
  const signalChild = signal=>{ try { child.kill(signal); } catch { /* 进程可能已经退出。 */ } };
  process.on('SIGINT', signalChild);
  process.on('SIGTERM', signalChild);
  let spawnFailed = false;
  child.once('error', ()=>{ spawnFailed = true; });
  const code = await new Promise(resolve=>child.once('close', (exitCode, signal)=>{
    const abnormal = exitCode !== 0 || signal !== null || spawnFailed;
    const prefix = stderrPrefix.toString('utf8');
    const stderrCategory = !stderrBytes ? 'none' : knownDiagnostics.find(([pattern])=>pattern.test(prefix))?.[1] ?? 'other';
    writeProcessTrace(trace, 'exit.json', {
      finishedAt:new Date().toISOString(), code:exitCode, signal,
      status:spawnFailed ? 'spawn_failed' : abnormal ? 'abnormal_exit' : 'exited',
      stderr:{bytes:stderrBytes, category:stderrCategory},
    });
    if (abnormal) process.stderr.write('finance_mcp_child_exit '+JSON.stringify({sessionId:trace.sessionId,code:exitCode,signal})+'\n');
    resolve(exitCode ?? 1);
  }));
  process.off('SIGINT', signalChild);
  process.off('SIGTERM', signalChild);
  return code;
}
