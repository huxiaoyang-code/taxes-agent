import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {payload,snapshot,withPayload} from './helpers/refactor-baseline-case.mjs';
import {fingerprintProof,verifiedCell} from './helpers/refactor-baseline-fingerprints.mjs';
import {sha} from './helpers/refactor-baseline-seal.mjs';
import {suspendedBankTools,withoutSuspendedBankTools} from './helpers/refactor-baseline-bank-tools.mjs';

test('批准的银行目录差异只移除原 15 项，其余顺序及字段保留',()=>{
  const keep = [{name:'ledger_query',inputSchema:{type:'object'}},{name:'bank_future_unapproved'}];
  const original = [keep[0],...suspendedBankTools.map(name=>({name})),keep[1]];
  assert.deepEqual(withoutSuspendedBankTools(original),keep);
  assert.deepEqual(withoutSuspendedBankTools(keep,{alreadyDisabledAllowed:true}),keep);
  assert.throws(()=>withoutSuspendedBankTools([...keep,suspendedBankTools[0]],{alreadyDisabledAllowed:true}));
  assert.throws(()=>withoutSuspendedBankTools([...original,suspendedBankTools[0]]));
});

test('证实封条推导，阻断审计 JSON 内的业务变更、无关指纹和内容不符的证明',t=>{
  const dir = mkdtempSync(join(tmpdir(),'step1-fingerprints-'));
  const files = new Set();
  t.after(()=>{for (const file of files) rmSync(join(dir,file)); rmdirSync(dir);});
  function record(value) {
    const bytes = Buffer.from(JSON.stringify(value)), key = sha(bytes);
    writeFileSync(join(dir,key),bytes);
    files.add(key);
    return key;
  }
  const before = sha('原封条'), after = sha('新封条');
  const old = record({seal:before,amount:1000}), fresh = record({seal:after,amount:1000});
  const badAmount = record({seal:after,amount:1001});
  const proof = () => fingerprintProof(dir,[{before,after,source:'合成封条'}]);
  const field = (digest,amount=1000) => JSON.stringify({resultDigest:digest,amount});
  const col = 'audit_operations.receipt_json';
  assert.equal(verifiedCell(col,field(old),field(fresh),proof())[0].path,'/resultDigest');
  assert.throws(()=>verifiedCell(col,field(old),field(fresh,1001),proof()),/非指纹字段/);
  assert.throws(()=>verifiedCell(col,field(old),field(badAmount),proof()),/内容有变化/);
  assert.throws(()=>verifiedCell('voucher_entries.debit',before,after,proof()),/业务列/);
  assert.throws(()=>verifiedCell(col,field(old),field(sha('无来源')),proof()),/ENOENT/);
  writeFileSync(join(dir,fresh),'错误的输入');
  assert.throws(()=>verifiedCell(col,field(old),field(fresh),proof()),/未通过复算/);
});

test('文本通道、附加内容和元数据的单独变化可检出',()=>{
  const value = {amount:1000,receipt:'原引用'};
  const reply = {jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:JSON.stringify(value,null,2)}],
    structuredContent:value,_meta:{financeCall:{callId:'本次调用'}}}};
  const changedText = structuredClone(reply);
  changedText.result.content[0].text += ' ';
  assert.throws(()=>payload(changedText));
  const verified = {...payload(reply),receipt:'已实际读回'};
  const changedMeta = structuredClone(reply);
  changedMeta.result._meta.financeCall.callId = '另一次调用';
  assert.notDeepEqual(withPayload(reply,verified),withPayload(changedMeta,verified));
  const extraBlock = structuredClone(reply);
  extraBlock.result.content.push({type:'text',text:'另一段内容'});
  assert.notDeepEqual(withPayload(reply,verified),withPayload(extraBlock,verified));
});

test('SQLite 终态能区别隐式 rowid 和 WAL 模式，兼容 WITHOUT ROWID',t=>{
  const dir = mkdtempSync(join(tmpdir(),'step0-snapshot-'));
  const file = join(dir,'synthetic.db'), db = new DatabaseSync(file);
  t.after(()=>{
    db.close();
    for (const suffix of ['','-wal','-shm','-journal']) rmSync(file+suffix,{force:true});
    rmdirSync(dir);
  });
  db.exec("CREATE TABLE periods(book TEXT, period TEXT, rowid TEXT, PRIMARY KEY(book,period));" +
    "INSERT INTO periods VALUES('A','01','业务字段'),('A','02','业务字段');" +
    "CREATE TABLE accounts(code TEXT PRIMARY KEY) WITHOUT ROWID; INSERT INTO accounts VALUES('5601');");
  const before = snapshot(file).tables;
  db.exec('UPDATE periods SET _rowid_=-_rowid_; UPDATE periods SET _rowid_=3+_rowid_');
  const after = snapshot(file).tables;
  assert.notDeepEqual(before.periods,after.periods);
  assert.deepEqual(before.accounts,after.accounts);
  assert.deepEqual(before.accounts.columns,['code']);
  assert.deepEqual(before.periods.rows.map(row=>row.slice(0,3)),after.periods.rows.map(row=>row.slice(0,3)));
  const recorded = snapshot(file);
  assert.equal(recorded.journalMode,'delete');
  db.exec('PRAGMA journal_mode=WAL');
  const wal = snapshot(file);
  assert.equal(wal.journalMode,'wal');
  assert.deepEqual(recorded.tables,wal.tables);
});
