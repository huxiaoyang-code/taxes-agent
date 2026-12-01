// 用正常 Node 入口和同一个全库门禁核对跨边界模块的实际解析。
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {copyFileSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,posix,resolve} from 'node:path';
import test from 'node:test';
import {fileURLToPath,pathToFileURL} from 'node:url';

const tools = fileURLToPath(new URL('../',import.meta.url));
const checkDir = '06-workbench/tools/dependency-cycles';
const backend = '06-workbench/server', mcp = '05-reconstruction/codex/mcp/finance-mcp';
test('深层和反向导入按 Node 实际解析的目标计入门禁',t=>{
  const root = mkdtempSync(join(tmpdir(),'finance-mcp-boundary-'));
  t.after(()=>{assert.equal(dirname(root),resolve(tmpdir()));rmSync(root,{recursive:true,force:true});});
  const put = (file,contents)=>{
    const path = join(root,file);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,contents);
  };
  const run = file=>spawnSync(process.execPath,[join(root,file)],{cwd:root,encoding:'utf8',windowsHide:true});
  const gate = ()=>spawnSync(process.execPath,[join(root,checkDir,'check.mjs'),'--mcp-boundary'],{cwd:root,encoding:'utf8',windowsHide:true});
  execFileSync('git',['init','-q',root]);
  put('.gitignore','node_modules/\n');
  for (const file of ['check.mjs','node_modules/typescript/package.json','node_modules/typescript/lib/typescript.js']) {
    const dest = join(root,checkDir,file);
    mkdirSync(dirname(dest),{recursive:true});
    copyFileSync(join(tools,file),dest);
  }
  const facade = backend+'/finance-mcp-facade.mjs', workModule = backend+'/inside.cjs', mcpModule = mcp+'/inside.cjs';
  put(facade,'export const value = 1;');
  put(workModule,'module.exports = 2;');
  put(mcpModule,'module.exports = 3;');
  put(mcp+'/allow.mjs',`import {value} from '${posix.relative(mcp,facade)}'; console.log(value);`);
  assert.equal(run(mcp+'/allow.mjs').stdout.trim(),'1');
  const good = gate();
  assert.equal(good.status,0,good.stderr);
  assert.equal(JSON.parse(good.stdout).after.boundary.facadeImports.length,1);

  const expected = [];
  for (const [callerDir,target,value] of [[mcp,workModule,2],[backend,mcpModule,3]]) {
    const specifier = JSON.stringify(posix.relative(callerDir,target));
    const spelling = process.platform==='win32' ? target.replace('inside.cjs','Inside.cjs') : target;
    const url = JSON.stringify(pathToFileURL(join(root,spelling)).href);
    const cases = {
      absolute:`import n from ${url}; console.log(n);`,
      dynamic:`console.log((await import(${specifier})).default);`,
      reexport:`export {default as n} from ${specifier}; console.log(${value});`,
      immediate:`import {createRequire} from 'node:module'; console.log(createRequire(import.meta.url)(${specifier}));`,
      named:`import {createRequire as make} from 'node:module'; const readLocal=make(import.meta.url); console.log(readLocal(${specifier}));`,
      namespace:`import * as Module from 'node:module'; const readLocal=Module.createRequire(import.meta.url); console.log(readLocal(${specifier}));`,
      lazy:`const {createRequire:make}=await import('node:module'); const readLocal=make(import.meta.url); console.log(readLocal(${specifier}));`,
      moduleClass:`import {Module} from 'node:module'; console.log(Module.createRequire(import.meta.url)(${specifier}));`,
      cjsImmediate:`const {createRequire}=require('node:module'); console.log(createRequire(__filename)(${specifier}));`,
      cjsAlias:`const {createRequire:make}=require('module'); const readLocal=make(__filename); console.log(readLocal(${specifier}));`,
      cjsNamespace:`const Module=require('node:module'); const make=Module.createRequire; console.log(make(__filename)(${specifier}));`,
    };
    for (const [kind,code] of Object.entries(cases)) {
      const source = callerDir+'/'+kind+(kind.startsWith('cjs')?'.cjs':'.mjs');
      put(source,code);
      const loaded = run(source);
      assert.equal(loaded.status,0,loaded.stderr);
      assert.equal(loaded.stdout.trim(),String(value));
      expected.push(source+' -> '+target);
    }
  }
  const rejected = gate();
  assert.equal(rejected.status,1,rejected.stderr);
  const boundary = JSON.parse(rejected.stdout).after.boundary;
  assert.deepEqual(boundary.violations.map(x=>x.source+' -> '+x.target).sort(),expected.sort());
  put(mcp+'/unknown.mjs',"import {createRequire} from 'node:module'; const local=createRequire(import.meta.url); local(process.argv[2]);");
  const unknown = gate();
  assert.equal(unknown.status,1);
  assert.match(unknown.stderr,/未归类动态导入/);
  put(mcp+'/unknown.mjs',"const {createRequire:make}=await import('node:module'); const local=make(process.argv[2]); local('./inside.cjs');");
  const unbound = gate();
  assert.equal(unbound.status,1);
  assert.match(unbound.stderr,/无法定位本地 createRequire 的基准/);
});
