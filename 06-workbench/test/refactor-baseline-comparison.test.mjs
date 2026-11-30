import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {payload,snapshot,withPayload} from './helpers/refactor-baseline-case.mjs';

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
