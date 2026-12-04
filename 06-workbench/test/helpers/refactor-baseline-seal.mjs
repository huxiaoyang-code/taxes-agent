// 先验证原始字节和封条的绑定，仅在跨版本对账副本中替换经验证的签名值。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
const digest = data => sha(stable(data));

export function verifyPostingEvidence(live,localValue,summary) {
  const root = join(live,'data/posting-attempts');
  const ids = readdirSync(root);
  assert.equal(ids.length,1);
  const dir = join(root,ids[0]), end = JSON.parse(readFileSync(join(dir,'result.json')));
  assert.equal(end.voucherId,localValue.id);
  const bytes = readFileSync(join(dir,end.validation.file));
  assert.equal(sha(bytes),end.validation.sha256);
  const {evidence} = JSON.parse(bytes);
  assert.equal(sha(JSON.stringify(evidence)),localValue.postingEvidenceDigest);
  const amounts = evidence.mappings.filter(row=>row.inputPointer.startsWith('/entries/'));
  assert.equal(amounts.length,3);
  for (const row of amounts) {
    const [source] = row.sources;
    assert.equal(source.calculation.artifactRef,summary.vouchers.detailRef);
    assert.equal(source.sha256,summary.evidence.result.sha256);
  }
}

export function inspectPaper(repo, audit, summary, annual = false) {
  const ref = summary.evidence.callRef;
  assert.match(ref, /^\d{8}T\d{9}Z_[a-f0-9-]{36}$/);
  const dir = join(audit,'artifacts',ref);
  const bytes = readFileSync(join(dir,'workpaper.json'));
  const descriptor = summary.evidence.result;
  assert.equal(descriptor.artifactRef,'finance-artifact:' + ref + '/workpaper.json');
  assert.equal(summary.vouchers.detailRef,descriptor.artifactRef);
  assert.equal(descriptor.bytes,bytes.length);
  assert.equal(descriptor.sha256,sha(bytes));

  const {files} = JSON.parse(readFileSync(join(dir,'evidence-index.json'),'utf8'));
  const code = new Map();
  for (const file of files) {
    const archived = readFileSync(join(dir,file.snapshot));
    assert.equal(file.bytes,archived.length);
    assert.equal(file.sha256,sha(archived));
    const isCode = file.originalPath.startsWith('code/');
    const name = isCode ? file.originalPath.slice(5) : file.originalPath;
    const actual = readFileSync(isCode ? join(repo,'06-workbench/server',name) : name);
    assert.ok(actual.equals(archived),'证据快照不符 ' + name);
    if (isCode) code.set(name,file.sha256);
  }
  assert.ok(code.has('agency-business.mjs') && code.has('agency-tax-rules.mjs'));
  const inventory = [...code].map(([path,sha256])=>({path,sha256})).sort((a,b)=>a.path.localeCompare(b.path));
  const codeDigest = digest(inventory);
  assert.equal(summary.rules.codeDigest,codeDigest);
  const paper = JSON.parse(bytes);
  const {contentDigest,...signed} = paper;
  assert.equal(contentDigest,digest(signed));
  function verifySession(session,scope) {
    assert.equal(session.codeDigest,codeDigest);
    assert.equal(session.dependencyDigest,digest({sourceRefs:session.sourceRefs,codeDigest,scope}));
  }
  if (annual) {
    assert.equal(paper.dependencies.length,12);
    for (const month of paper.dependencies) verifySession(month,{...paper.scope,period:month.period});
    assert.equal(paper.dependencyDigest,digest(paper.dependencies));
  } else {
    verifySession(paper,paper.scope);
  }

  // 原件、范围、规则、计算、条目、警告等全部保留；源文件内容另按原始哈希核验。
  const comparableSummary = structuredClone(summary);
  comparableSummary.rules.codeDigest = '<已核验代码摘要>';
  comparableSummary.evidence.result.sha256 = '<已核验底稿字节摘要>';
  const comparablePaper = structuredClone(paper);
  comparablePaper.contentDigest = '<已核验内容摘要>';
  comparablePaper.dependencyDigest = '<已核验依赖摘要>';
  if (annual) {
    for (const month of comparablePaper.dependencies) {
      month.codeDigest = '<已核验代码摘要>';
      month.dependencyDigest = '<已核验依赖摘要>';
    }
  } else comparablePaper.codeDigest = '<已核验代码摘要>';
  return {summary:comparableSummary,paper:comparablePaper,inventory,codeDigest,rawPaperSha256:descriptor.sha256,rawSummary:summary};
}
