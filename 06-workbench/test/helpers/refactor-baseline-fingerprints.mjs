// 仅当两个原生 SHA-256 的输入逐字节只差已证实的上游指纹时，才承认派生关系。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {sha} from './refactor-baseline-seal.mjs';

const digest = /^[0-9a-f]{64}$/;
const tokens = /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g;

export function fingerprintProof(directory,roots) {
  const nodes = new Map(), visiting = new Set();
  for (const {before,after,source} of roots) {
    assert.ok(digest.test(before) && digest.test(after));
    if (before !== after) nodes.set(before+'/'+after,{before,after,source});
  }
  function bytesDifferOnlyByFingerprints(left,right) {
    assert.equal(left.length,right.length,'指纹以外的字节长度有变化');
    const before = left.toString('latin1'), after = right.toString('latin1');
    const parents = new Set();
    let offset = 0;
    for (const match of before.matchAll(tokens)) {
      assert.ok(before.slice(offset,match.index)===after.slice(offset,match.index),'指纹以外的内容有变化');
      const value = match[0], next = after.slice(match.index,match.index+64);
      if (value !== next) parents.add(prove(value,next));
      offset = match.index+64;
    }
    assert.ok(before.slice(offset)===after.slice(offset),'指纹以外的内容有变化');
    return [...parents];
  }
  function prove(before,after) {
    assert.ok(digest.test(before) && digest.test(after) && before!==after,'差异不是一对 SHA-256');
    const id = before+'/'+after;
    if (nodes.has(id)) return id;
    assert.ok(!visiting.has(id),'指纹来源成环');
    visiting.add(id);
    const read = key => {
      const bytes = readFileSync(join(directory,key));
      assert.equal(sha(bytes),key,'指纹输入字节未通过复算');
      return bytes;
    };
    try {
      const parents = bytesDifferOnlyByFingerprints(read(before),read(after));
      assert.ok(parents.length,'派生指纹缺少版本来源');
      nodes.set(id,{before,after,parents});
    } finally {visiting.delete(id);}
    return id;
  }
  return {prove,bytesDifferOnlyByFingerprints,nodes};
}

const caseHash = /^\/(?:contentDigest|fingerprint|sourceRefs\/\d+\/(?:sha256|recordSha256|mappings\/\d+\/sources\/\d+\/sha256|sources\/\d+\/(?:currentSha256|sha256)))$/;
const jsonColumns = new Map([
  ['audit_operations.receipt_json',/^\/resultDigest$/],
  ['business_memory_cases.content_json',caseHash],
  ['business_memory_state.source_state_json',/^\/references\/[^/]+$/]
]);
const scalarColumns = new Set(['business_memory_cases.content_digest','business_memory_state.fingerprint','business_memory_component_migrations.backup_sha256']);

export function verifiedCell(column,left,right,proof) {
  const fields = [];
  if (scalarColumns.has(column)) return [{path:'',proof:proof.prove(left,right)}];
  const allowed = jsonColumns.get(column);
  assert.ok(allowed,'业务列发生变化 '+column);
  function visit(a,b,path) {
    if (Object.is(a,b)) return;
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      assert.equal(Array.isArray(a),Array.isArray(b),'字段类型变化 '+path);
      assert.deepEqual(Object.keys(a),Object.keys(b),'字段或顺序变化 '+path);
      for (const key of Object.keys(a)) visit(a[key],b[key],path+'/'+key);
      return;
    }
    assert.ok(allowed.test(path),'非指纹字段有变化 '+column+path);
    fields.push({path,proof:proof.prove(a,b)});
  }
  visit(JSON.parse(left),JSON.parse(right),'');
  proof.bytesDifferOnlyByFingerprints(Buffer.from(left),Buffer.from(right));
  assert.ok(fields.length,'原始 JSON 存在未解释差异 '+column);
  return fields;
}

export function reconcileFingerprintChanges(a,b,directory) {
  const oldFiles = new Map(a.inventory.map(file=>[file.path,file.sha256]));
  const newFiles = new Map(b.inventory.map(file=>[file.path,file.sha256]));
  const inventory = {before:oldFiles.size,after:newFiles.size,
    added:[...newFiles.keys()].filter(path=>!oldFiles.has(path)),
    removed:[...oldFiles.keys()].filter(path=>!newFiles.has(path)),
    changed:[...oldFiles.keys()].filter(path=>newFiles.has(path) && oldFiles.get(path)!==newFiles.get(path))};
  const roots = [{source:'月度和年度代码清单，核对归档和实际源文件',inventory,before:a.codeDigest,after:b.codeDigest}];
  function recorder(run) {
    const observed = sha(readFileSync(join(run.repo,'06-workbench/server/finance-call-chain.mjs')));
    for (const summary of [run.raw.monthly,run.raw.annual]) {
      const begin = JSON.parse(readFileSync(join(run.dir,'audit',summary.evidence.callRef,'begin.json')));
      assert.equal(begin.recorderCodeDigest,observed,'调用记录器原始字节与记录封条不一致');
    }
    return observed;
  }
  roots.push({source:'两份调用 begin.json 的 recorderCodeDigest 及记录器源文件',before:recorder(a),after:recorder(b)});
  const proof = fingerprintProof(directory,roots);
  const changes = [], unexplained = [];
  const normalized = structuredClone(b.sqlite);
  for (const [table,baseTable] of Object.entries(a.sqlite.tables)) {
    const current = normalized.tables[table];
    if (!current || !isDeepStrictEqual(baseTable.columns,current.columns) || baseTable.rows.length!==current.rows.length) continue;
    const rowid = current.columns.indexOf('@sqlite-rowid');
    for (const [index,row] of current.rows.entries()) {
      const old = baseTable.rows[index];
      for (const [col,after] of row.entries()) {
        if (isDeepStrictEqual(old[col],after)) continue;
        const column = current.columns[col], entry = {table,row:index,rowid:row[rowid]?.integer,column};
        try {
          entry.fields = verifiedCell(table+'.'+column,old[col],after,proof);
          changes.push(entry);
          row[col] = old[col];
        } catch(error) {unexplained.push({...entry,reason:error.message});}
      }
    }
  }
  const local = structuredClone(b.localValue);
  let postingRef = null;
  if (local.postingEvidenceDigest !== a.localValue.postingEvidenceDigest) {
    try {
      postingRef = proof.prove(a.localValue.postingEvidenceDigest,local.postingEvidenceDigest);
      local.postingEvidenceDigest = a.localValue.postingEvidenceDigest;
    } catch(error) {unexplained.push({field:'localValue.postingEvidenceDigest',reason:error.message});}
  }
  return {normalized,local,report:{roots,sqliteCells:changes,unexplained,postingRef,proofs:[...proof.nodes.values()]}};
}
