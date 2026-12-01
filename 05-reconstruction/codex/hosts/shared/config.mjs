import {existsSync, statSync, realpathSync, mkdirSync, writeFileSync} from 'node:fs';
import {isAbsolute, resolve, dirname, join, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {businessSessionFiles} from './business-session.mjs';
import {captureCorrectionSources} from '../../../../06-workbench/server/voucher-correction-proof.mjs';

export const repoRoot=resolve(dirname(fileURLToPath(import.meta.url)),'../../../..');
const fail=code=>{throw Object.assign(new Error(code),{code});};
function absolute(value,label){if(typeof value!=='string'||!isAbsolute(value)||/[\0\r\n]/.test(value))fail('host_'+label+'_absolute_required');return resolve(value);}
function existing(value,label,kind){const path=absolute(value,label);if(!existsSync(path)||!(kind==='file'?statSync(path).isFile():statSync(path).isDirectory()))fail('host_'+label+'_missing');return realpathSync(path);}
export function createContext({nodePath,apiBase,modelBackend,databasePath,outputDir,auditDir,sourceRoot,pythonPath,voucherCorrections,correctionOriginals,...unsupported}){
  if(Object.keys(unsupported).some(key=>key!=='host'))fail('host_arguments_invalid');
  if(modelBackend!==undefined&&!['builtin','http'].includes(modelBackend))fail('host_model_backend_invalid');
  nodePath=existing(nodePath,'node','file');
  const db=absolute(databasePath,'database'),out=absolute(outputDir,'output');
  if(existsSync(out))fail('host_output_must_be_new');
  existing(dirname(out),'output_parent','directory');
  if(typeof apiBase!=='string')fail('host_api_base_required');
  let url;try{url=new URL(apiBase);}catch{fail('host_api_base_invalid');}
  if(url.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||url.username||url.password||url.search||url.hash||url.pathname!=='/'||!url.port)fail('host_api_base_loopback_required');
  const plugin=existing(join(repoRoot,'plugins/finance'),'plugin_root','directory');
  existing(join(plugin,'.claude-plugin/plugin.json'),'plugin_manifest','file');
  const serverPath=join(repoRoot,'05-reconstruction/codex/mcp/finance-mcp/server.mjs'),skillsDir=existing(join(plugin,'skills'),'plugin_skills','directory');
  const traceRoot=auditDir===undefined?join(out,'finance-call-records'):absolute(auditDir,'audit_directory');
  const mcpEnv={FINANCE_MCP_PROFILE:'direct',FINANCE_QUERY_DISCOVERY:'canonical',FINANCE_SKILL_DISCOVERY:'focused',FINANCE_API_BASE:url.origin,FINANCE_DATABASE_PATH:db,FINANCE_AUDIT_DIR:traceRoot,FINANCE_BUSINESS_SESSION:join(out,'.finance/business-session.json')};
  if(modelBackend==='builtin'){
    mcpEnv.FINANCE_MODEL_BACKEND='builtin';
    mcpEnv.FINANCE_WORKSPACE=out;
  }
  if(auditDir===undefined)mcpEnv.FINANCE_AUDIT_MODE='bound_account';
  if(sourceRoot!==undefined)mcpEnv.FINANCE_SOURCE_ROOT=existing(sourceRoot,'source_root','directory');
  if(pythonPath!==undefined)mcpEnv.FINANCE_PYTHON_PATH=existing(pythonPath,'python','file');
  let correctionManifest;
  if(correctionOriginals!==undefined&&voucherCorrections!=='delegated')fail('host_correction_delegation_required');
  if(voucherCorrections!==undefined){
    if(voucherCorrections!=='delegated'||!mcpEnv.FINANCE_SOURCE_ROOT)fail('host_correction_delegation_invalid');
    const originals=captureCorrectionSources(mcpEnv.FINANCE_SOURCE_ROOT,correctionOriginals?{paths:correctionOriginals}:{});
    correctionManifest=JSON.stringify({databasePath:db,sourceRoot:mcpEnv.FINANCE_SOURCE_ROOT,originals})+'\n';
    mcpEnv.FINANCE_CORRECTION_SOURCE_DIGEST=createHash('sha256').update(correctionManifest).digest('hex');
  }
  return {repoRoot,nodePath,serverPath,skillsDir,auditDir:traceRoot,apiBase:url.origin,databasePath:db,outputDir:out,mcpEnv,correctionManifest,mcp:{command:nodePath,args:[serverPath],env:mcpEnv,cwd:repoRoot}};
}
export function writeBundle(context,bundle){
  if(!Array.isArray(bundle?.files)||!bundle.files.length)fail('host_files_required');
  const files=[...bundle.files,...(bundle.host?businessSessionFiles({...context,host:bundle.host}):[])];
  if(context.correctionManifest)files.push({path:'.finance/correction-sources.json',content:context.correctionManifest});
  const names=new Set();
  for(const file of files){
    if(typeof file.path!=='string'||!file.path||isAbsolute(file.path)||file.path.includes('\\')||file.path.split('/').some(p=>!p||p==='.'||p==='..')||/[\0\r\n:]/.test(file.path)||typeof file.content!=='string')fail('host_file_invalid');
    const path=resolve(context.outputDir,file.path),rel=relative(context.outputDir,path);if(rel.startsWith('..'+sep)||isAbsolute(rel)||names.has(path.toLowerCase()))fail('host_file_invalid');names.add(path.toLowerCase());
  }
  mkdirSync(context.outputDir); // 仅允许全新独占输出，绝不合并到用户配置。
  if(bundle.host) mkdirSync(join(context.outputDir,'outputs'));
  for(const file of files){const path=join(context.outputDir,file.path);mkdirSync(dirname(path),{recursive:true});writeFileSync(path,file.content,{encoding:'utf8',flag:'wx'});}
  return {outputDir:context.outputDir,files:files.map(f=>f.path),notes:bundle.notes??[],modelInvoked:false};
}
