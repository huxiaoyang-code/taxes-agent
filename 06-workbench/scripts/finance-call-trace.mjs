#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { queryProcessTracing } from '../../05-reconstruction/codex/mcp/finance-mcp/process-trace.mjs';

try {
  const {values} = parseArgs({options:{
    workspace:{type:'string'}, 'audit-dir':{type:'string'}, 'session-id':{type:'string'},
    'call-id':{type:'string'}, tool:{type:'string'}, limit:{type:'string'}, help:{type:'boolean'},
  }});
  if (values.help) {
    console.log('node scripts/finance-call-trace.mjs (--workspace 工作区 | --audit-dir 调用记录目录) [--session-id 会话号] [--tool 工具名] [--call-id 调用号] [--limit 条数]');
  } else {
    const result = queryProcessTracing({
      workspace:values.workspace, auditDir:values['audit-dir'], sessionId:values['session-id'],
      callId:values['call-id'], tool:values.tool, limit:values.limit === undefined ? undefined : Number(values.limit),
    });
    console.log(JSON.stringify(result, null, 2));
  }
} catch {
  console.error('finance_trace_query_failed: 请检查查询参数及本机记录目录。');
  process.exitCode = 1;
}
