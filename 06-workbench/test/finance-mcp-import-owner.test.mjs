import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixtureEnv, post, startServer } from './local-audit-http.test.mjs';
import { boundQueryHost } from './helpers/bound-query-host.mjs';

test('已绑定的宿主仅能为本企业建账或导入，正式追加的重试不重复写期初', async () => {
  const fixture = fixtureEnv('finance-import-owner-');
  const data = fixture.env.WORKBENCH_DATA_DIR;
  const web = await startServer(fixture);
  const host = boundQueryHost(data, web.base);
  const enterprise = {enterpriseKey:'IMPORT-OWNER-A'};
  const other = {enterpriseKey:'IMPORT-OWNER-B'};
  const period = '2026-01';
  const meta = {name:'合成导入企业甲',start_period:period,taxpayer_type:'小规模纳税人',accounting_standard:'小企业会计准则'};
  const payload = {account_set:meta,opening_balances:[{code:'1002',debit:81.27},{code:'3001',credit:81.27}],vouchers:[]};
  function state() {
    const db = new DatabaseSync(join(data,'workbench.db'), {readOnly:true});
    try {
      return {
        books:db.prepare('SELECT account_set_id,enterprise_key FROM import_enterprise_account_sets ORDER BY account_set_id').all(),
        openings:db.prepare('SELECT account_set_id,code,debit,credit FROM opening_balances ORDER BY account_set_id,code').all(),
      };
    } finally { db.close(); }
  }
  try {
    const book = await post(web,'/api/account-sets',{...meta,enterprise});
    assert.equal(book.status,201);
    const id = book.body.id;
    const client = await host.open(id,period);
    const before = state();
    const source = {system:'合成旧账',enterpriseKey:enterprise.enterpriseKey};
    const append = {batchId:'batch-A',source,accountSetId:id,mode:'append',confirmNewBinding:true,payload};
    const {accountSetId, ...appendWithoutId} = append;
    const foreign = {...source,enterpriseKey:other.enterpriseKey};
    const attempts = [
      ['account_set_create',{...meta,enterprise:other}],
      ['legacy_book_import',{enterprise:other,payload}],
      ['legacy_book_import',{enterprise:other,payload,dryRun:false}],
      ['book_import_incremental',{...append,source:foreign}],
      ['book_import_incremental',{...append,source:foreign,dryRun:false}],
      ['book_import_incremental',{...append,enterprise:other}],
      ['book_import_incremental',{...appendWithoutId,account_set_id:String(accountSetId+1),dryRun:false}],
    ];
    for (const [name,args] of attempts) {
      const reply = await client.call(name,args);
      assert.equal(reply.isError,true,name);
      assert.equal(reply.data.error,'finance_memory_session_conflict',reply.text);
    }
    assert.deepEqual(state(),before);
    const preview = await client.call('book_import_incremental',{...append,source:{...source,enterpriseKey:' ＩＭＰＯＲＴ-ＯＷＮＥＲ-Ａ '}});
    assert.equal(preview.isError,false,preview.text);
    assert.equal(preview.data.applied,false,preview.text);
    assert.deepEqual(state(),before);
    const applied = await client.call('book_import_incremental',{...append,dryRun:false});
    assert.equal(applied.data.projection?.openingBalancesApplied,2,applied.text);
    const after = state();
    assert.equal(after.books.length,1);
    assert.equal(after.openings.find(row=>row.account_set_id===id && row.code==='1002')?.debit,81.27);
    const replay = await client.call('book_import_incremental',{...append,dryRun:false});
    assert.equal(replay.data.projection?.status,'idempotent_replay',replay.text);
    assert.equal(replay.data.projection.openingBalancesApplied,0);
    assert.deepEqual(state(),after);
  } finally {
    await host.close();
    await web.close();
  }
});
