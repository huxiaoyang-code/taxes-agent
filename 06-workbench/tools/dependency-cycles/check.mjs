// 运行源码的静态图、字面量 import() 图和含可枚举动态入口的完整图。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {dirname,isAbsolute,join,posix,relative,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs,isDeepStrictEqual} from 'node:util';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
const excluded = /(?:^|\/)(?:test|tests|evals|fixtures|upstream)\//;
// 在历史提交和当前提交中使用相同的运行源码口径，检测器本身属于开发工具。
const checkerPaths = new Set(['tools/dependency-cycles/check.mjs','06-workbench/tools/dependency-cycles/check.mjs']);
const source = p => /\.[cm]?[jt]sx?$/.test(p) && !excluded.test(p) && !/-test\.mjs$/.test(p) && !checkerPaths.has(p);
const git = (args,input) => execFileSync('git',args,{cwd:root,input,maxBuffer:128*1024*1024});
function loadFiles(ref) {
  if (ref !== undefined) {
    ref = git(['rev-parse','--verify','--end-of-options',ref+'^{commit}']).toString().trim();
    assert.match(ref,/^[a-f0-9]{40}$/);
  }
  const list = ref ? ['ls-tree','-r','--name-only','-z',ref] : ['ls-files','--cached','--others','--exclude-standard','-z'];
  const paths = git(list).toString().split('\0').filter(source).sort();
  if (!ref) return {ref:'worktree',files:new Map(paths.filter(p=>existsSync(join(root,p))).map(p=>[p,readFileSync(join(root,p),'utf8')]))};
  const stream = git(['cat-file','--batch'],paths.map(p=>ref+':'+p+'\n').join(''));
  const files = new Map();
  let offset = 0;
  for (const path of paths) {
    const end = stream.indexOf(10,offset);
    const header = /^([a-f0-9]+) blob (\d+)$/.exec(stream.toString('ascii',offset,end));
    assert.ok(header,'无法读取 '+path);
    const size = Number(header[2]);
    files.set(path,stream.toString('utf8',end+1,end+1+size));
    offset = end+size+2;
  }
  return {ref,files};
}

// 这三处由操作者指定服务或从宿主安装包加载，不构成已知的仓库内导入边。其他非字面量入口必须可解析。
const external = new Map([
  ['06-workbench/scripts/bank-reconcile.mjs',new Set(['pathToFileURL(abs).href'])],
  ['06-workbench/scripts/quarter-export.mjs',new Set(["pathToFileURL(require.resolve('@oai/artifact-tool')).href"])],
  ['06-workbench/scripts/direct-pi-probe.mjs',new Set([
    ...['core/extensions/loader','extensions/mcp/runtime','index','extensions/index','cli/args'].map(p=>"pathToFileURL(join(piRoot,'dist/"+p+".js')).href"),
    "pathToFileURL(join(dirname(corePackage),'dist/index.js')).href"
  ])]
]);

function components(graph) {
  const order = new Map(), low = new Map(), stack = [], active = new Set(), groups = [];
  function visit(file) {
    order.set(file,order.size); low.set(file,order.get(file)); stack.push(file); active.add(file);
    for (const next of graph.get(file)) {
      if (!order.has(next)) {
        visit(next);
        low.set(file,Math.min(low.get(file),low.get(next)));
      } else if (active.has(next)) low.set(file,Math.min(low.get(file),order.get(next)));
    }
    if (low.get(file)!==order.get(file)) return;
    const group = [];
    let node;
    do {node=stack.pop();active.delete(node);group.push(node);} while(node!==file);
    if (group.length>1 || graph.get(file).has(file)) groups.push(group.sort());
  }
  for (const file of graph.keys()) if (!order.has(file)) visit(file);
  return groups.sort((a,b)=>a[0].localeCompare(b[0]));
}

const mcpDirectory = '05-reconstruction/codex/mcp/finance-mcp/';
const facade = '06-workbench/server/finance-mcp-facade.mjs';

// Node 按宿主文件系统解析路径。图中的节点始终使用 Git 登记的原拼写。
const pathKey = name => process.platform==='win32' ? name.toLowerCase() : name;
function requireCalls(ast) {
  const factories = new Set(), modules = new Set(), loaders = new Map(), variables = [];
  const moduleName = node => node && ts.isStringLiteralLike(node) && ['node:module','module'].includes(node.text);
  function unwrap(node) {
    while (node && (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node))) node = node.expression;
    return node;
  }
  function member(node,name) {
    if (ts.isPropertyAccessExpression(node) && node.name.text===name) return node.expression;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text===name) return node.expression;
  }
  function plainRequire(node) {
    return ts.isIdentifier(node) && node.text==='require' || member(node,'require')?.getText(ast)==='module';
  }
  function moduleObject(node) {
    node = unwrap(node);
    if (!node) return false;
    if (ts.isIdentifier(node)) return modules.has(node.text);
    const moduleClass = member(node,'Module') ?? member(node,'default');
    if (moduleClass) return moduleObject(moduleClass);
    return ts.isCallExpression(node) && moduleName(node.arguments[0])
      && (node.expression.kind===ts.SyntaxKind.ImportKeyword || plainRequire(node.expression));
  }
  function factory(node) {
    node = unwrap(node);
    return node && (ts.isIdentifier(node) ? factories.has(node.text) : moduleObject(member(node,'createRequire')));
  }
  function factoryCall(node) {
    node = unwrap(node);
    return node && ts.isCallExpression(node) && factory(node.expression) ? node : null;
  }
  function collect(node) {
    if (ts.isImportDeclaration(node) && moduleName(node.moduleSpecifier)) {
      const clause = node.importClause, bindings = clause?.namedBindings;
      if (clause?.name) modules.add(clause.name.text);
      if (bindings && ts.isNamespaceImport(bindings)) modules.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) for (const name of bindings.elements) {
        const original = (name.propertyName ?? name.name).text;
        if (original==='createRequire') factories.add(name.name.text);
        if (original==='Module' || original==='default') modules.add(name.name.text);
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) variables.push(node);
    ts.forEachChild(node,collect);
  }
  // 同一文件可能以 ESM、CommonJS 或 await import 取得模块，再绑定工厂和加载器。
  // 解析具名别名到稳定为止，函数体出现在外层声明之前时也使用相同的来源。
  if (ast.text.includes('createRequire') || ast.text.includes('node:module')) {
    collect(ast);
    let known;
    do {
      known = factories.size+modules.size+loaders.size;
      for (const {name,initializer} of variables) {
        const value = unwrap(initializer);
        if (moduleObject(value)) {
          if (ts.isIdentifier(name)) modules.add(name.text);
          if (ts.isObjectBindingPattern(name)) for (const binding of name.elements) {
            if (!ts.isIdentifier(binding.name)) continue;
            const original = (binding.propertyName ?? binding.name).text;
            if (original==='createRequire') factories.add(binding.name.text);
            if (original==='Module' || original==='default') modules.add(binding.name.text);
          }
        } else if (ts.isIdentifier(name)) {
          if (factory(value)) factories.add(name.text);
          const loader = factoryCall(value) ?? (ts.isIdentifier(value) && loaders.get(value.text));
          if (loader) loaders.set(name.text,loader);
        }
      }
    } while (known!==factories.size+modules.size+loaders.size);
  }
  return expression => {
    const f = unwrap(expression);
    return factoryCall(f) || (ts.isIdentifier(f) && loaders.get(f.text)) || plainRequire(f);
  };
}

function scan(ref,checkBoundary=false) {
  const {ref:version,files} = loadFiles(ref);
  const spellings = new Map([...files.keys()].map(path=>[pathKey(path),path]));
  assert.equal(spellings.size,files.size,'当前文件系统无法区分部分 Git 路径');
  const graphs = Array.from({length:3},()=>new Map([...files.keys()].map(p=>[p,new Set()])));
  const runtimeInputs = [], templateEdges = [], violations = [], facadeImports = [];
  for (const [path,text] of files) {
    const ast = ts.createSourceFile(path,text,ts.ScriptTarget.Latest,true);
    assert.equal(ast.parseDiagnostics.length,0,'源码解析失败 '+path);
    const getRequire = requireCalls(ast);
    function inspectBoundary(target,node) {
      if (!checkBoundary) return;
      const forward = pathKey(path).startsWith(mcpDirectory) && pathKey(target).startsWith('06-workbench/');
      const reverse = pathKey(path).startsWith('06-workbench/server/') && pathKey(target).startsWith(mcpDirectory);
      if (!forward && !reverse) return;
      const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line+1;
      const entry = {source:path,line,target};
      if (forward && target===facade) facadeImports.push(entry);
      else violations.push(entry);
    }
    function edge(target,level) {
      for (let i=level;i<graphs.length;i++) graphs[i].get(path).add(target);
    }
    function spec(node,level,loader=true) {
      if (!node) return;
      if (loader!==true && (ts.isStringLiteralLike(node) ? node.text.startsWith('.') : true)) {
        const anchor = loader.arguments[0]?.getText(ast);
        assert.ok(anchor==='import.meta.url' || anchor==='__filename','无法定位本地 createRequire 的基准 '+path+' '+anchor);
      }
      if (ts.isStringLiteralLike(node)) {
        const value = node.text;
        let name;
        const fileUrl = /^file:/i.test(value);
        const absolute = fileUrl || isAbsolute(value);
        if (value.startsWith('.')) {
          const url = new URL(value,pathToFileURL(join(root,path)));
          name = relative(root,fileURLToPath(url)).replaceAll('\\','/');
        } else if (absolute) {
          name = relative(root,fileUrl?fileURLToPath(value):value).replaceAll('\\','/');
        } else return;
        const found = [name,name+'.mjs',name+'.js',name+'.ts',name+'/index.js'].map(p=>spellings.get(pathKey(p))).find(Boolean);
        inspectBoundary(found ?? name,node);
        if (excluded.test(pathKey(name)) || (absolute && !found)) return;
        assert.ok(found,'无法解析本地模块 '+path+' → '+value);
        edge(found,level);
        return;
      }
      if (ts.isTemplateExpression(node) && node.head.text.startsWith('.') && node.templateSpans.length===1) {
        const pattern = posix.normalize(posix.join(posix.dirname(path),node.head.text+'{part}'+node.templateSpans[0].literal.text));
        const [prefix,suffix] = pathKey(pattern).split('{part}');
        const matches = [...files.keys()].filter(p=>pathKey(p).startsWith(prefix)&&pathKey(p).endsWith(suffix)&&
          !p.slice(prefix.length,suffix?p.length-suffix.length:p.length).includes('/'));
        assert.ok(matches.length>0,'动态入口没有候选文件 '+path+' '+pattern);
        for (const target of matches) {inspectBoundary(target,node);edge(target,2);templateEdges.push([path,target]);}
        return;
      }
      const expression = node.getText(ast);
      assert.ok(external.get(path)?.has(expression),'未归类动态导入 '+path+' '+expression);
      runtimeInputs.push({path,expression});
    }
    function walk(node) {
      if (ts.isImportDeclaration(node)||ts.isExportDeclaration(node)) spec(node.moduleSpecifier,0);
      else if (ts.isCallExpression(node) && node.expression.kind===ts.SyntaxKind.ImportKeyword) spec(node.arguments[0],1);
      else if (ts.isCallExpression(node)) {
        const loader = getRequire(node.expression);
        if (loader) spec(node.arguments[0],0,loader);
      }
      ts.forEachChild(node,walk);
    }
    walk(ast);
  }
  const [statics,literal,expanded] = graphs.map(g=>({edges:[...g.values()].reduce((sum,targets)=>sum+targets.size,0),groups:components(g)}));
  return {version,files:files.size,static:statics,literal,expanded,templateEdges,runtimeInputs,
    ...(checkBoundary && {boundary:{facade,facadeImports,violations}})};
}

const {values} = parseArgs({options:{before:{type:'string'},after:{type:'string'},removed:{type:'string'},'mcp-boundary':{type:'boolean'}}});
assert.equal(values.before!==undefined,values.removed!==undefined,'逐环验收须同时指定 --before 和 --removed');
const after = scan(values.after,values['mcp-boundary']);
const report = {parser:'typescript@'+ts.version,after,zero:after.expanded.groups.length===0};
if (values.before!==undefined) {
  report.before = scan(values.before);
  const removed = values.removed.replaceAll('\\','/');
  report.removed = {};
  for (const kind of ['static','literal','expanded']) {
    const groups = report.before[kind].groups;
    const retired = groups.filter(group=>group.includes(removed));
    report.removed[kind] = retired;
    const remaining = groups.filter(group=>!group.includes(removed));
    report[kind+'Matches'] = isDeepStrictEqual(remaining,after[kind].groups);
  }
  report.passed = report.removed.expanded.length===1 && report.staticMatches && report.literalMatches && report.expandedMatches;
} else report.passed = report.zero;
if (after.boundary?.violations.length) report.passed = false;
console.log(JSON.stringify(report,null,2));
process.exitCode = report.passed ? 0 : 1;
