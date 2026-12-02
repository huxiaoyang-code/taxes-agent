// 已生成的工作区在此解析启动参数、选择宿主并接续账套绑定。
import {join} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {HOST_VERSION,businessSessionLauncher,loadBusinessHost,loadBoundBusinessSession,prepareBoundBusinessSession,boundDatabaseError,verifyBusinessWorkspace} from './business-session-binding.mjs';
export {SESSION_VERSION,HOST_VERSION,BUSINESS_MEMORY_ROUTING,sessionPath,readHostJson,loadBusinessHost,
 assertSameScope,loadBoundBusinessSession,prepareBoundBusinessSession} from './business-session-binding.mjs';

const fail=code=>{throw Object.assign(new Error(code),{code});};
export function businessHostConfig(context){
 return {version:HOST_VERSION,host:context.host,workspace:context.outputDir,repoRoot:context.repoRoot,nodePath:context.nodePath,databasePath:context.databasePath,auditDir:context.auditDir,mcpEnv:context.mcpEnv};
}
export function businessSessionFiles(context){
 const config=businessHostConfig(context);
 return [
  {path:'.finance/host.json',content:JSON.stringify(config,null,2)+'\n'},
  {path:'start-business-session.mjs',content:businessSessionLauncher(context.repoRoot,'runBusinessSession')},
  {path:'business-memory-context.mjs',content:businessSessionLauncher(context.repoRoot,'runBusinessContext')},
 ];
}
export function parseBusinessArgs(args){
 const out={hostArgs:[]};let rest=false;
 for(let i=0;i<args.length;i++){
  const name=args[i];if(rest){out.hostArgs.push(name);continue;}if(name==='--'){rest=true;continue;}
  if(['--help','--check','--prepare-only'].includes(name)){if(out[name])fail('host_business_arguments_invalid');out[name]=true;}
  else if(['--account-set-id','--period'].includes(name)){if(out[name]!==undefined||!args[i+1]||args[i+1].startsWith('--'))fail('host_business_arguments_invalid');out[name]=args[++i];}
  else fail('host_business_arguments_invalid');
 }
 if(out['--help'])return out;
 if(Boolean(out['--account-set-id'])!==Boolean(out['--period']))fail('host_business_explicit_target_required');
 if(out['--account-set-id']!==undefined){const id=Number(out['--account-set-id']);if(!/^[1-9]\d*$/.test(out['--account-set-id'])||!Number.isSafeInteger(id)||!/^202[67]-(0[1-9]|1[0-2])$/.test(out['--period']))fail('host_business_target_invalid');out.target={accountSetId:id,period:out['--period']};}
 if((out['--check']&&out['--prepare-only'])||((out['--check']||out['--prepare-only'])&&out.hostArgs.length))fail('host_business_check_cannot_launch');
 if(out.hostArgs.includes('--check'))fail('host_business_use_top_level_check');
 return out;
}
export async function runBusinessSession(workspaceUrl,args){
 try {return await startBusinessSession(workspaceUrl,args);}
 catch(error){throw await boundDatabaseError(error,fileURLToPath(workspaceUrl));}
}
async function startBusinessSession(workspaceUrl,args){
 const options=parseBusinessArgs(args),workspace=fileURLToPath(workspaceUrl);
 if(options['--help']){console.log('node start-business-session.mjs [--account-set-id <实际账套ID> --period YYYY-MM] [--prepare-only | --check | -- <宿主启动参数>]\n--prepare-only 绑定账套并准备本机记忆目录；--check 只读核对已有绑定，显示 MEMORY.md 路径。一个工作区固定一家账套及本期，换企业或月份时使用新工作区。');return;}
 const hostName=loadBusinessHost(workspace).host;
 if(hostName==='quarter')fail('host_business_use_quarter_session');
 if(options['--check']){
  const bound=loadBoundBusinessSession(workspace);
  if(options.target&&(options.target.accountSetId!==bound.target.accountSetId||options.target.period!==bound.target.period))fail('host_business_binding_mismatch');
  await verifyBusinessWorkspace(bound.config,bound.session.scope,{remember:false});
  console.log(JSON.stringify({status:'checked',scope:bound.session.scope,auditDir:bound.session.auditDir,memoryPath:bound.memoryPath,modelInvoked:false,readOnly:true},null,2));return;
 }
 if(!options['--prepare-only']&&hostName==='claude-code'){
  const {parseClaudeArgs,buildClaudeLaunchSpec}=await import('../claude-code/launcher.mjs'),nativeOptions=parseClaudeArgs(options.hostArgs);
  if(nativeOptions['--check'])fail('host_business_use_top_level_check');
  if(nativeOptions['--resume'])buildClaudeLaunchSpec(workspace,nativeOptions);
 }
 const bound=await prepareBoundBusinessSession(workspace,options.target);
 if(options['--prepare-only']){console.log(JSON.stringify({status:'prepared',scope:bound.session.scope,auditDir:bound.session.auditDir,memoryPath:bound.memoryPath,modelInvoked:false,readOnly:false},null,2));return;}
 const host=bound.config.host;
 if(host==='pi'){const {runPi}=await import('../pi/launcher.mjs');await runPi(pathToFileURL(join(workspace,'pi-host.json')),options.hostArgs,bound);}
 else if(host==='dsh'){const {runDsh}=await import('../dsh/launcher.mjs');await runDsh(bound.config.nodePath,workspaceUrl,options.hostArgs,bound);}
 else if(host==='claude-code'){const {runClaude}=await import('../claude-code/launcher.mjs');await runClaude(workspaceUrl,options.hostArgs,bound);}
 else {const {runZcode}=await import('../zcode/launcher.mjs');await runZcode(workspaceUrl,options.hostArgs,bound);}
}
export async function runBusinessContext(workspaceUrl,args){
 const workspace=fileURLToPath(workspaceUrl);
 if(args.length===1&&args[0]==='--check'){
  let bound;
  try {bound=loadBoundBusinessSession(workspace);}
  catch(error){throw await boundDatabaseError(error,workspace);}
  await verifyBusinessWorkspace(bound.config,bound.session.scope,{remember:false});
  console.log(JSON.stringify({status:'checked',scope:bound.session.scope,memoryPath:bound.memoryPath,readOnly:true,modelInvoked:false},null,2));return;
 }
 if(args.length===1&&['--claude-hook','--claude-guard'].includes(args[0])){
  const {runClaudeHook}=await import('../claude-code/business-memory-hook.mjs');await runClaudeHook(workspace,args[0]);return;
 }
 fail('host_business_context_arguments_invalid');
}
