import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpStdioClient } from '../../../05-reconstruction/codex/mcp/finance-mcp/mcp-stdio-client.mjs';

const generator = fileURLToPath(new URL('../../scripts/finance-host-config.mjs',import.meta.url));

// 旧 HTTP 套件用各自的临时库。测试显式选账套，每次切换都关闭原进程，使用正常启动配置。
export function boundQueryHost(dataDirectory, apiBase) {
  let client;
  async function close() {
    await client?.close();
    client = undefined;
  }
  async function open(accountSetId, period) {
    await close();
    const workspace = join(dataDirectory,'query-host-'+randomUUID());
    const run = (entry,args) => execFileSync(process.execPath,[entry,...args],{cwd:dataDirectory,windowsHide:true,stdio:'pipe'});
    run(generator,['--host','claude-code','--node',process.execPath,'--database',join(dataDirectory,'workbench.db'),
      '--api-base',apiBase,'--out',workspace]);
    run(join(workspace,'start-business-session.mjs'),['--account-set-id',String(accountSetId),'--period',period,'--prepare-only']);
    const {args,env}=JSON.parse(readFileSync(join(workspace,'.mcp.json'),'utf8')).mcpServers.finance;
    client = new McpStdioClient(args[0],{cwd:workspace,env,timeoutMs:20000}).start();
    await client.initialize('bound-synthetic-ledger');
    return client;
  }
  return {open,close};
}
