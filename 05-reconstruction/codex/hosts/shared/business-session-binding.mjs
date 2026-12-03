// 宿主使用已核实的账套定位本机记忆文件，文件内容由宿主原生读写。
import {existsSync,lstatSync,realpathSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {isAbsolute,resolve,dirname,basename,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {resolveDirectFinanceTarget} from '../../../../06-workbench/server/direct-finance-target.mjs';
import {assertRestoreOpenPath} from '../../../../06-workbench/server/local-restore-control.mjs';
import {isQuarterHost} from '../../../../06-workbench/server/quarter-workspace-config.mjs';

export const SESSION_VERSION='finance-business-session/1';
export const HOST_VERSION='finance-business-host/1';
export const BUSINESS_MEMORY_ROUTING='确认账套和月份后，使用 .finance/business-session.json 的 memoryPath 所指的 MEMORY.md，沿用本期适用的口径。首次建立、补充或变更口径、用户要求精简时，按 company-baseline/SKILL.md 核对依据，按统一格式保存并读回。';
const REPO_ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../../../..');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&resolve(a).toLowerCase()===resolve(b).toLowerCase();
export const sessionPath=workspace=>join(resolve(workspace),'.finance/business-session.json');
export function businessSessionLauncher(repoRoot,entry){
 const runtime=pathToFileURL(join(repoRoot,'05-reconstruction/codex/hosts/shared/business-session.mjs')).href;
 return `#!/usr/bin/env node\nimport {${entry}} from ${JSON.stringify(runtime)};\nawait ${entry}(new URL('.',import.meta.url),process.argv.slice(2));\n`;
}
function readHostFile(path,readError='host_business_file_invalid'){
 let st;try{st=lstatSync(path);}catch{fail('host_business_file_missing');}
 if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>1024*1024)fail('host_business_file_invalid');
 try{return readFileSync(path,'utf8');}catch{fail(readError);}
}
export function readHostJson(path){
 const contents=readHostFile(path,'host_business_json_invalid');
 try{return JSON.parse(contents);}catch{fail('host_business_json_invalid');}
}
function matchesHostInstallation(config,workspace,previousInstallation){
 if(samePath(config.repoRoot,REPO_ROOT))return true;
 if(!previousInstallation||config.mcpEnv?.FINANCE_MODEL_BACKEND!==undefined||typeof config.repoRoot!=='string'||!isAbsolute(config.repoRoot))return false;
 // 迁移安装目录后，只核对旧工作区保存的启动文件文本。真实账套和审计目录仍由当前程序验证。
 return readHostFile(join(workspace,'start-business-session.mjs'))===businessSessionLauncher(config.repoRoot,'runBusinessSession');
}
export function loadBusinessHost(workspace,{builtinOnly=false,previousInstallation=false,quarterRepoRoot}={}){
 const config=readHostJson(join(resolve(workspace),'.finance/host.json'));
 if(builtinOnly && config?.mcpEnv?.FINANCE_MODEL_BACKEND!=='builtin')return null;
 if(config?.version!==HOST_VERSION)fail('host_business_config_invalid');
 const quarter=isQuarterHost(config,resolve(workspace));
 // 季度准备器可使用显式选择的产品目录；标准输入输出子进程仍自行核对它的实际安装。
 const installed=matchesHostInstallation(config,workspace,previousInstallation)||(quarter&&quarterRepoRoot===config.repoRoot);
 if(!(['pi','claude-code','dsh','zcode'].includes(config.host)||quarter)||!installed||!samePath(realpathSync(config.workspace),realpathSync(workspace))||config.mcpEnv?.FINANCE_MCP_PROFILE!=='direct')fail('host_business_config_invalid');
 for(const path of [config.nodePath,config.databasePath,config.auditDir])if(typeof path!=='string'||!isAbsolute(path)||/[\0\r\n]/.test(path))fail('host_business_config_invalid');
 if(!samePath(config.mcpEnv.FINANCE_DATABASE_PATH,config.databasePath)||!samePath(config.mcpEnv.FINANCE_AUDIT_DIR,config.auditDir)||!samePath(config.mcpEnv.FINANCE_BUSINESS_SESSION,sessionPath(workspace)))fail('host_business_config_invalid');
 return config;
}
// 首次绑账和接续已有绑定均以已核实的工作区识别旧工作台，离线时保留原缺库错误。
export async function boundDatabaseError(error, workspace, checkBinding) {
  if (error?.code !== 'finance_target_database_missing') return error;
  if (!checkBinding) {
    const config = loadBusinessHost(workspace, {builtinOnly:true});
    if (!config || config.mcpEnv.FINANCE_API_TOKEN || process.env.FINANCE_API_TOKEN) return error;
    const {checkWorkbenchBinding} = await import('../../../../06-workbench/server/workbench-endpoint-binding.mjs');
    checkBinding = () => checkWorkbenchBinding(config.mcpEnv.FINANCE_API_BASE, config.databasePath);
  }
  try { await checkBinding(); }
  catch (endpointError) {
    if (endpointError.code === 'finance_workbench_restart_required') {
      return Object.assign(new Error('finance_workbench_restart_required：请关闭旧工作台和宿主，用新版在同一工作区重新启动。'), {code:endpointError.code});
    }
  }
  return error;
}
function memoryLocation({dbPath,scope}){
 if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(scope.databaseInstanceId??''))fail('host_business_instance_invalid');
 const root=join(dirname(dbPath),'.finance-memory'),ledger=join(root,basename(dbPath));
 const instance=join(ledger,scope.databaseInstanceId);
 const memoryDirectory=join(instance,String(scope.accountSetId)),memoryPath=join(memoryDirectory,'MEMORY.md');
 // 沿实际账库的目录定位，拒绝把记忆目录或文件链接到其他账套。
 for(const path of [root,ledger,instance,memoryDirectory]){
  const st=lstatSync(path,{throwIfNoEntry:false});
  if(st&&(st.isSymbolicLink()||!st.isDirectory()))fail('host_business_memory_path_invalid');
 }
 const file=lstatSync(memoryPath,{throwIfNoEntry:false});
 if(file&&(file.isSymbolicLink()||!file.isFile()||file.nlink!==1))fail('host_business_memory_path_invalid');
 return {memoryDirectory,memoryPath};
}
export function assertSameScope(expected,actual){
 if(!expected||!actual||['enterpriseKey','databaseInstanceId','accountSetId','period','currency'].some(key=>expected[key]!==actual[key]))fail('host_business_scope_mismatch');
}
function usesBuiltinDatabase(config){
 return config?.mcpEnv?.FINANCE_MODEL_BACKEND==='builtin'&&!config.mcpEnv.FINANCE_API_TOKEN&&!process.env.FINANCE_API_TOKEN;
}
function readSessionTarget(config,target){
 // 和内置工作区核库一样，给并发冷启动的 SQLite 恢复短锁留一秒。
 const options={busyTimeoutMs:usesBuiltinDatabase(config)?1000:0};
 assertRestoreOpenPath(config.databasePath,options);
 return resolveDirectFinanceTarget(target,config.databasePath,options);
}
function accountAuditDirectory(binding){
 return join(dirname(binding.dbPath),'.finance-call-records',basename(binding.dbPath),binding.scope.databaseInstanceId,String(binding.scope.accountSetId));
}
export function loadBoundBusinessSession(workspace,{previousInstallation=false,quarterRepoRoot}={}){
 const config=loadBusinessHost(workspace,{previousInstallation,quarterRepoRoot}),path=sessionPath(workspace);
 if(!existsSync(path))fail('host_business_binding_required');
 const session=readHostJson(path);
 if(session.version!==SESSION_VERSION||session.host!==config.host||!samePath(session.workspace,realpathSync(workspace))||!samePath(session.databasePath,config.databasePath)||(session.sourceRoot??null)!==(config.mcpEnv.FINANCE_SOURCE_ROOT??null))fail('host_business_binding_mismatch');
 const target={accountSetId:session.scope?.accountSetId,period:session.scope?.period};
 const binding=readSessionTarget(config,target);assertSameScope(session.scope,binding.scope);
 const memory=memoryLocation(binding);
 const expectedAudit=session.auditMode==='bound_account'&&config.mcpEnv.FINANCE_AUDIT_MODE==='bound_account'?accountAuditDirectory(binding):config.auditDir;
 if(!samePath(session.auditDir,expectedAudit))fail('host_business_binding_mismatch');
 if(session.memoryPath!==undefined&&session.memoryPath!==memory.memoryPath)fail('host_business_memory_path_mismatch');
 return {config,session,path,target,...memory};
}
export async function prepareBoundBusinessSession(workspace,target,{quarterRepoRoot}={}){
 const path=sessionPath(workspace);
 if(existsSync(path)){
  const bound=loadBoundBusinessSession(workspace,{quarterRepoRoot});
  if(target&&(target.accountSetId!==bound.target.accountSetId||target.period!==bound.target.period))fail('host_business_binding_immutable');
  await verifyBusinessWorkspace(bound.config,bound.session.scope);
  mkdirSync(bound.memoryDirectory,{recursive:true,mode:0o700});
  return bound;
 }
 if(!target)fail('host_business_binding_required');
 const config=loadBusinessHost(workspace,{quarterRepoRoot});
 const binding=readSessionTarget(config,target),memory=memoryLocation(binding);
 await verifyBusinessWorkspace(config,binding.scope);
 // 未绑定工作区已有调用或整理件时继续使用原址，避免交接引用在首次绑定时失效。
 const useAccountAudit=config.mcpEnv.FINANCE_AUDIT_MODE==='bound_account'&&!existsSync(config.auditDir);
 const session={version:SESSION_VERSION,host:config.host,workspace:realpathSync(workspace),databasePath:binding.dbPath,scope:binding.scope,
  sourceRoot:config.mcpEnv.FINANCE_SOURCE_ROOT??null,auditDir:useAccountAudit?accountAuditDirectory(binding):config.auditDir,
  ...(useAccountAudit?{auditMode:'bound_account'}:{}),memoryPath:memory.memoryPath};
 mkdirSync(memory.memoryDirectory,{recursive:true,mode:0o700});
 writeFileSync(path,JSON.stringify(session,null,2)+'\n',{encoding:'utf8',flag:'wx',mode:0o600});
 return {config,session,path,target,...memory};
}

export async function verifyBusinessWorkspace(config,scope,{remember=true}={}) {
 if(!usesBuiltinDatabase(config))return;
 const {verifyWorkspaceDatabasePath}=await import('../../../../06-workbench/server/workspace-database-identity.mjs');
 verifyWorkspaceDatabasePath(config.workspace,config.databasePath,{remember,expectedInstanceId:scope.databaseInstanceId});
}
