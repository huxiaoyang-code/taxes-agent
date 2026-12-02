// 季度业务宿主：隔离目录和原生MCP运输，不编排记账步骤或计算答案。
import {readFileSync,writeFileSync,mkdirSync,readdirSync,lstatSync,realpathSync,existsSync,appendFileSync} from 'node:fs';
import {resolve,dirname,join,relative,isAbsolute,extname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {connectQuarterLedger,prepareQuarterDatabase,quarterHostConfig} from './quarter-ledger-session.mjs';
import {QUARTER_ENDPOINT} from '../server/quarter-workspace-config.mjs';

export const PRODUCT_ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
export const CONFIG_NAME='.quarter-host.json';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const inside=(root,path)=>{const part=relative(resolve(root),resolve(path));return part===''||!isAbsolute(part)&&part!=='..'&&!part.startsWith('..\\')&&!part.startsWith('../');};
const fail=message=>{throw Error(message);};
function noLinks(path){for(let at=resolve(path);;at=dirname(at)){if(existsSync(at)&&lstatSync(at).isSymbolicLink())fail('业务目录不允许链接跳转。');if(dirname(at)===at)break;}}
export {noLinks as assertNoLinks};
export function secureFile(path,{root,maxBytes=20*1024*1024}={}){const full=resolve(path);if(root&&!inside(root,full))fail('文件不在本次获准目录。');noLinks(full);const stat=lstatSync(full);if(!stat.isFile()||stat.nlink!==1||stat.size>maxBytes)fail('文件类型、链接数或大小不符合读取范围。');return readFileSync(full);}
const save=(path,value)=>writeFileSync(path,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
function gitVersion(root,expectedHead){let head=null,dirty=null;try{head=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();dirty=!!execFileSync('git',['status','--porcelain','--untracked-files=normal'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();}catch{if(expectedHead)fail('无法核对指定产品或插件版本。');}if(expectedHead&&(!/^[a-f0-9]{40}$/.test(expectedHead)||head!==expectedHead||dirty))fail('指定版本必须为已提交且干净的精确HEAD。');return {head,dirty};}
export function prepareQuarterWorkspace({materialsDir,workspace,productRoot=PRODUCT_ROOT,productHead,maintenanceDir,...unsupported}){
 if(Object.keys(unsupported).length)fail('不支持外部插件路径或版本参数。');
 if(!materialsDir||!workspace||!maintenanceDir)fail('必须明确原件目录、全新工作目录和维护记录目录。');
 const pluginRoot=join(productRoot,'plugins/finance');
 const source=realpathSync(resolve(materialsDir)),output=resolve(workspace),plugin=realpathSync(resolve(pluginRoot)),product=realpathSync(resolve(productRoot)),maintenance=resolve(maintenanceDir);noLinks(source);noLinks(output);noLinks(plugin);noLinks(maintenance);
 if(existsSync(output)||inside(source,output)||inside(output,source)||inside(output,maintenance))fail('业务工作目录必须全新且与来源、维护记录分离。');
 if(!existsSync(join(plugin,'skills'))||!existsSync(join(plugin,'.claude-plugin/plugin.json')))fail('插件目录须指向实际finance插件。');
 const productVersion=gitVersion(product,productHead),files=[];
 function visit(dir,prefix=''){for(const name of readdirSync(dir)){const full=join(dir,name),rel=prefix?prefix+'/'+name:name,stat=lstatSync(full);if(stat.isSymbolicLink())fail('公开资料不允许链接。');if(/(?:^|[\/])(?:private|oracle|answers?|tests?|node_modules|\.git)(?:[\/.]|$)/i.test(rel)||/题库|答案|金标|模拟|合成/.test(rel))fail('公开资料目录包含维护或答案文件。');if(stat.isDirectory())visit(full,rel);else{if(!['.json','.csv','.md','.txt','.xlsx','.pdf'].includes(extname(name).toLowerCase()))fail('公开资料含非业务文件类型。');const bytes=secureFile(full,{root:source});if(['.json','.csv','.md','.txt'].includes(extname(name).toLowerCase())&&/题库|金标|参考答案|模拟(?:数据|企业|题)|合成(?:数据|企业|题)|oracle|fixture/i.test(bytes.toString('utf8')))fail('业务资料中包含维护侧说明，应由资料作者分离后再准备。');files.push({relative:rel,bytes,sha256:sha(bytes)});}}}
 visit(source);if(!files.some(file=>file.relative==='业务委托.md'))fail('公开资料须包含正常中文业务委托。');
 mkdirSync(output,{recursive:false});const sourceRoot=join(output,'业务资料');mkdirSync(sourceRoot);for(const file of files){const target=join(sourceRoot,file.relative);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,file.bytes,{flag:'wx',mode:0o600});}
 const config={version:'finance-quarter-workspace/1',workspace:output,productRoot:product,sourceRoot,databasePath:join(output,'账库','workbench.db'),auditDir:join(output,'调用记录'),reportDir:join(output,'报表'),outputDir:join(output,'输出'),periodFrom:'2026-01',periodThrough:'2026-03',productVersion};save(join(output,CONFIG_NAME),config);writeFileSync(join(output,'业务工具说明.md'),businessToolGuide(config),{flag:'wx',mode:0o600});
 mkdirSync(maintenance,{recursive:true});const record=join(maintenance,'quarter-'+randomUUID()+'.json');save(record,{version:'quarter-maintenance/1',createdAt:new Date().toISOString(),materialOrigin:'人工构造业务资料，仅用于隔离验收；不是真实企业原件。',workspace:output,source,productVersion,files:files.map(({relative,sha256})=>({file:relative,sha256}))});return {workspace:output,taskPath:join(sourceRoot,'业务委托.md'),configurationPath:join(output,CONFIG_NAME),maintenanceRecord:record};
}
function businessToolGuide(config){return `# 业务工具使用\n\n本次账库与产出仅在此业务工作目录：${config.workspace}。业务资料位于“业务资料”，请按业务委托自主处理；工具说明本身不是业务原件。\n\n启动持久业务连接：\n\n\`node "${join(config.productRoot,'06-workbench/scripts/quarter-session.mjs')}" --workspace "${config.workspace}"\`\n\n每行输入一个请求。正式建账成功后，终端按真实回执绑定本企业。指定季度内的账务月份即可切月，同月调用复用同一进程。\n\n- \`{"method":"document/read","args":{"file":"业务委托.md","offset":0,"limit":80}}\` 按页读取获准原件，保留表头与行号。\n- \`{"method":"tools/list"}\` 查看正常工具名称与简介。\n- \`{"method":"tool_schema","name":"所需工具名"}\` 按需查看该工具原生合同。\n- \`{"tool":"所需工具名","args":{}}\` 按合同调用一次业务工具；具体参数来自原件和工具查询。\n- \`finance_calculation_run\` 运行获授权的Python/JavaScript脚本，保存实际输入输出与输入文件快照（来源性质待核），返回独立派生文件及计算记录索引。无需先建账或重放完整季度。脚本按当前用户权限运行，非安全沙箱，不得借此改原件、账库或读凭据；Python须配置FINANCE_PYTHON_PATH绝对路径。\n- \`finance_workpaper_details\` 可按其合同分页核对原生凭证草稿、库存与退货成本，不替代实际过账。\n- \`finance_quarter_review\` 从实际账库生成完整中文季度账表，返回HTML及账表数据路径。\n- \`{"method":"close"}\` 结束连接。\n\n工作簿导出：使用已配置的表格运行时Node执行 \`"${join(config.productRoot,'06-workbench/scripts/quarter-export.mjs')}" --workspace "${config.workspace}" --bundle "本次账表数据路径" --output-dir "${join(config.outputDir,'新产出目录')}"\`。该导出器只呈现本次原生账表；模型也可用脚本或宿主表格能力生成独立中文账表，不要求转换为原生bundle。\n\n读取资料时自动保留原结构，业务传参时另以businessEvidence保留中文字段映射与规则说明；模型整理不是原件。原生计算金额使用工具支持的可信引用，不能复制到新文件冒充原件。自主选择Python、表格或既有计算器，比例拆分和重分类保留版本化脚本/工作表，不需新增业务schema。计算记录索引不是完整业务报告；中文账表、规则及参数说明由脚本或表格产出。保留缺件，正式账务继续遵守原生期间和过账控制。\n`;}
export function loadQuarterWorkspace(workspace){
 if(typeof workspace!=='string'||!workspace)fail('需明确本次业务工作目录。');
 const root=resolve(workspace);noLinks(root);
 const config=JSON.parse(secureFile(join(root,CONFIG_NAME),{root}));
 if(Object.hasOwn(config,'pluginRoot')||Object.hasOwn(config,'pluginVersion'))fail('旧插件路径配置不再支持，请重新生成工作区。');
 if(config.version!=='finance-quarter-workspace/1'||!isAbsolute(config.workspace??'')||
    realpathSync.native(config.workspace)!==realpathSync.native(root)||
    config.periodFrom!=='2026-01'||config.periodThrough!=='2026-03')fail('业务工作目录或季度配置不匹配。');
 noLinks(config.workspace);
 for(const [key,tail]of Object.entries({sourceRoot:'业务资料',databasePath:join('账库','workbench.db'),auditDir:'调用记录',reportDir:'报表',outputDir:'输出'})){
   if(config[key]!==join(config.workspace,tail))fail('本次账库、原件和产出必须在隔离工作目录中。');noLinks(config[key]);
 }
 return config;
}
function cleanEnv(){
 return Object.fromEntries(Object.entries(process.env).filter(([key])=>
  !/(?:TOKEN|API.?KEY|AUTH|SECRET|PASSWORD|COOKIE)/i.test(key)&&
  (!/^FINANCE_/i.test(key)||['FINANCE_PYTHON_PATH','FINANCE_API_TIMEOUT_MS'].includes(key.toUpperCase()))));
}
export function assertQuarterArguments(config,args,tool){if(!args||typeof args!=='object'||Array.isArray(args))fail('工具参数必须为对象。');
 const nativeImport=['legacy_book_import','book_import_incremental'].includes(tool);
 if(nativeImport&&args.paths){
  for(const field of ['meta','accounts','openings','vouchers']){
   const path=args.paths[field];
   if(!path)continue;
   if(typeof path!=='string'||!isAbsolute(path)||!inside(config.workspace,path))fail('导入文件路径必须属于本次业务工作目录。');
   noLinks(path);
   const file=lstatSync(path);
   if(!file.isFile()||file.nlink!==1)fail('导入资料必须为本次工作目录内的普通文件。');
  }
 }
 // 通用脚本参数不是账库操作scope；只在此校验已声明的来源路径，完整合同由MCP校验。
 if(tool==='finance_calculation_run'){for(const source of args.sources??[]){if(typeof source?.path!=='string'||!isAbsolute(source.path)||!inside(config.sourceRoot,source.path))fail('计算来源必须属于本次获准原件目录。');noLinks(source.path);}return true;}
 function walk(value,key='',depth=0){if(typeof value==='string'){
  if(['dbPath','databasePath'].includes(key)&&resolve(value)!==config.databasePath)fail('不能切换到本次工作目录外的账库。');
  // 资产新增卡片的顶层起提期间是历史事实，由原生卡片校验；不是本次计提操作期间。
  const historicalAssetStart=tool==='asset_create'&&key==='start_period'&&depth===1;
  if((key==='period'||key==='start_period'&&!historicalAssetStart&&!nativeImport)&&!/^2026-0[1-3]$/.test(value))fail('本次业务授权期间为2026年第一季度。');
  if(['path','manifestPath','manifestPaths','inputPath','inputPaths','outputDir','auditDir','storePath'].includes(key)){if(!isAbsolute(value)||!inside(config.workspace,value))fail('工具文件路径必须属于本次业务工作目录。');noLinks(value);}
 }else if(Array.isArray(value))value.forEach(child=>walk(child,key,depth+1));else if(value&&typeof value==='object')for(const [childKey,child]of Object.entries(value))walk(child,childKey,depth+1);}walk(args);return true;}
export async function openQuarterHost(config){
 if(Object.hasOwn(config,'pluginRoot')||Object.hasOwn(config,'pluginVersion'))fail('不支持外部插件配置。');
 config=loadQuarterWorkspace(config.workspace);
 for(const dir of [dirname(config.databasePath),config.auditDir,config.reportDir,config.outputDir]){noLinks(dir);mkdirSync(dir,{recursive:true});}
 const host=quarterHostConfig(config,config.workspace,QUARTER_ENDPOINT);
 const database=await prepareQuarterDatabase(config);
 const env={...cleanEnv(),...host.mcpEnv,WORKBENCH_DATA_DIR:dirname(config.databasePath),FINANCE_REPORT_DIR:config.reportDir,FINANCE_API_TOKEN:'',HOST:'127.0.0.1',PORT:'0',NODE_NO_WARNINGS:'1'};
 const id=randomUUID(),log=join(config.auditDir,'宿主-'+id+'.log'),record=join(config.auditDir,'宿主-'+id+'.json'),startedAt=new Date().toISOString();
 let ledger,closing,apiBase,queue=Promise.resolve();
 const backend=spawn(process.execPath,[join(config.productRoot,'06-workbench/server/server.mjs'),...(database.create?['--create-database']:[])],{cwd:config.workspace,env,stdio:['ignore','pipe','pipe'],windowsHide:true,shell:false});
 const close=()=>closing??=(async()=>{await queue;try{await ledger?.close();}finally{if(backend.exitCode===null&&backend.signalCode===null)await new Promise(ok=>{const timer=setTimeout(()=>{backend.kill('SIGKILL');ok();},3000);backend.once('close',()=>{clearTimeout(timer);ok();});backend.kill();});save(record,{version:'quarter-host-session/1',startedAt,finishedAt:new Date().toISOString(),backendAddress:apiBase??null,databasePath:config.databasePath,hostKind:'quarter-native-mcp-cli',hostStartsModel:false,executorKind:'由调用方Agent执行，非Pi模型宿主',agentTelemetry:{tokens:null,context:null,status:'unknown',meaning:'当前CLI无法取得执行Agent服务的真实用量，不用文件字节估算冒充。'},meaning:'仅宿主运输记录；业务参数、原件和结果由MCP自动调用记录保存。'});}})();
 const schedule=action=>{if(closing)return Promise.reject(Error('季度连接已关闭。'));const request=queue.then(action);queue=request.catch(()=>{});return request;};
 try{apiBase=await new Promise((ok,no)=>{let text='',finished=false;const done=(error,value)=>{if(finished)return;finished=true;clearTimeout(timer);error?no(error):ok(value);},timer=setTimeout(()=>done(Error('本机业务后台启动超时。')),20000);backend.once('error',error=>done(error));backend.once('exit',()=>done(Error('本机业务后台提前退出。')));backend.stdout.on('data',chunk=>{const part=chunk.toString();appendFileSync(log,part);text+=part;const match=text.match(/http:\/\/127\.0\.0\.1:\d+/);if(match)done(null,match[0]);});backend.stderr.on('data',chunk=>appendFileSync(log,chunk));});
  ledger=await connectQuarterLedger(config,{apiBase,env,connectionId:id});
  return {apiBase,close,list:()=>schedule(()=>ledger.list()),async call(tool,args={}){
   const request=structuredClone(args);assertQuarterArguments(config,request,tool);return schedule(()=>ledger.call(tool,request));}};
 }catch(error){await close();throw error;}finally{database.finish?.();}
}
export function parseQuarterOptions(args,allowed){const out={};for(let i=0;i<args.length;i++){if(args[i]==='--help'){out.help=true;continue;}if(!allowed.includes(args[i])||!args[i+1])fail('命令参数不完整或不支持。');out[args[i].slice(2)]=args[++i];}return out;}
