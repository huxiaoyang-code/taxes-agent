import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const workbench = join(repo, '06-workbench');
const mcp = join(repo, '05-reconstruction/codex/mcp/finance-mcp');
const cli = join(workbench, 'scripts/finance-call-trace.mjs');
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^FINANCE_|^WORKBENCH_|^NODE_OPTIONS$/i.test(name)));
const run = (file,args,env=clean)=>execFileSync(process.execPath,[file,...args],{encoding:'utf8',env,windowsHide:true});
const query = (...args)=>JSON.parse(run(cli,args));

function stdio(command,args,{input = '', env = clean}={}) {
  return new Promise((resolve,reject)=>{
    const child=spawn(command,args,{env,stdio:['pipe','pipe','pipe'],windowsHide:true});
    let output='',stderr='';
    child.stdout.on('data',chunk=>{output+=chunk;});
    child.stderr.on('data',chunk=>{stderr+=chunk;});
    child.stdin.on('error',error=>{if(error.code !== 'EPIPE') reject(error);});
    child.once('error',reject);
    child.once('close',(code,signal)=>resolve({code,signal,output,stderr,supervisorPid:child.pid}));
    child.stdin.end(input);
  });
}

test('生成的 Claude stdio 按会话、工具和调用编号查询，审计以同一标识关联',async()=>{
  const root=mkdtempSync(join(tmpdir(),'finance-trace-generated-')), workspace=join(root,'workspace');
  const db=join(root,'must-not-open.sqlite');
  run(join(workbench,'scripts/finance-host-config.mjs'),['--host','claude-code','--node',process.execPath,
    '--api-base','http://127.0.0.1:1','--database',db,'--out',workspace]);
  const config=JSON.parse(readFileSync(join(workspace,'.mcp.json'),'utf8')).mcpServers.finance;
  const hostSessionId=randomUUID();
  const requests=[
    {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'synthetic',version:'1'}}},
    {jsonrpc:'2.0',method:'notifications/initialized'},
    {jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'skills_list',arguments:{view:'focused'}}},
  ];
  const result=await stdio(config.command,config.args,{input:requests.map(value=>JSON.stringify(value)).join('\n')+'\n',
    env:{...clean,...config.env,FINANCE_CLAUDE_LAUNCH_ID:hostSessionId}});
  assert.equal(result.code,0,result.stderr);
  const responses=result.output.trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(responses.find(r=>r.id===1).result.protocolVersion,'2025-06-18');
  const callId=responses.find(r=>r.id===2).result._meta.financeCall.callId;
  const {sessions:[session]}=query('--workspace',workspace,'--session-id',hostSessionId,'--tool','skills_list','--call-id',callId);
  assert.deepEqual([session.host,session.hostSessionId,session.supervisorPid,session.lastStage,session.exit.status],
    ['claude-code',hostSessionId,result.supervisorPid,'tool','exited']);
  assert.notEqual(session.pid,session.supervisorPid);
  assert.equal(session.requestCount,1);
  assert.deepEqual([session.requests[0].requestId,session.requests[0].callId,session.requests[0].callStatus],[2,callId,'returned']);
  const begin=JSON.parse(readFileSync(join(config.env.FINANCE_AUDIT_DIR,callId,'begin.json'),'utf8'));
  assert.deepEqual(begin.transport,{sessionId:session.sessionId,requestId:2});
  assert.equal(query('--workspace',workspace,'--session-id',randomUUID()).total,0);
  const absent=join(root,'absent');
  assert.equal(query('--audit-dir',absent).total,0);
  assert.equal(existsSync(absent),false);
  assert.equal(existsSync(db),false);
});

test('独立监督者在启动、握手和工具的合成异常退出后保存可查线索',async()=>{
  const root=mkdtempSync(join(tmpdir(),'finance-trace-crash-'));
  const supervisor=new URL('../../05-reconstruction/codex/mcp/finance-mcp/stdio-supervisor.mjs',import.meta.url).href;
  const tracing=new URL('../../05-reconstruction/codex/mcp/finance-mcp/process-trace.mjs',import.meta.url).href;
  const runner=join(root,'supervisor.mjs'),child=join(root,'fixture.mjs');
  const operationId=randomUUID(),callId='20261204T053000000Z_'+randomUUID();
  writeFileSync(runner,`import {runSupervisedStdio} from ${JSON.stringify(supervisor)}; process.exitCode=await runSupervisedStdio(${JSON.stringify(child)});`);
  writeFileSync(child,`
    import {createRequestTrace} from ${JSON.stringify(tracing)};
    const stage=process.env.SYNTHETIC_STAGE;
    if(stage!=='startup'){
      const log=createRequestTrace();
      if(stage==='handshake') log('initialize', 'SYNTHETIC-SECRET-REQUEST');
      else log('tools/call', 14, 'skills_list', ${JSON.stringify(operationId)}).linked(${JSON.stringify(callId)});
    }
    process.stderr.write('FATAL ERROR: SYNTHETIC PRIVATE RAW STDERR', ()=>process.exit(42));
  `);
  const auditDir=join(root,'audit');
  assert.equal(query('--audit-dir',auditDir).total,0);
  assert.equal(existsSync(auditDir),false);
  for(const stage of ['startup','handshake','tool']){
    const result=await stdio(process.execPath,[runner],{env:{...clean,FINANCE_AUDIT_DIR:auditDir,SYNTHETIC_STAGE:stage}});
    assert.equal(result.code,42,result.stderr);
    assert.equal(result.output,'');
    const diagnostic=JSON.parse(result.stderr.replace(/^.*finance_mcp_child_exit /s,''));
    const session=query('--audit-dir',auditDir,'--session-id',diagnostic.sessionId).sessions[0];
    assert.equal(session.lastStage,stage);
    assert.equal(session.exit.status,'abnormal_exit');
    assert.equal(session.exit.code,42);
    assert.ok(session.exit.stderr.bytes>0);
    assert.equal(session.exit.stderr.category,'node_fatal_error');
    assert.doesNotMatch(JSON.stringify(session),/SYNTHETIC PRIVATE|SYNTHETIC-SECRET/);
    if(stage==='handshake') assert.match(session.requests[0].requestId,/^sha256:/);
    if(stage==='tool'){
      const call=query('--audit-dir',auditDir,'--call-id',callId,'--tool','skills_list').sessions[0].requests[0];
      assert.deepEqual([call.requestId,call.requestedOperationId,call.callStatus],[14,operationId,'unknown']);
      assert.equal(call.nativeOperationId,undefined);
    }
  }
  const damaged=join(auditDir,'mcp-processes',randomUUID());
  mkdirSync(damaged);
  writeFileSync(join(damaged,'start.json'),'{{');
  assert.equal(query('--audit-dir',auditDir).total,3);
});
