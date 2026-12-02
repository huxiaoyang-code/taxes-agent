import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {
  connectVoucherHost, localEnv, observeVoucherPeriod, readCommittedVoucherRecords, readRestartedVoucherRef,
  seedVoucherBooks, startVoucherWeb, voucherPeriodTools, writeFixtureOptions,
} from './helpers/voucher-period-write-case.mjs';

for (const builtin of [false,true]) test(`${builtin?'内置宿主':'兼容工作台'}执行凭证和期末操作，共用账库并持有本端回执`,async () => {
  const repo = resolve(import.meta.dirname,'../..');
  const root = mkdtempSync(join(tmpdir(),'voucher-period-'));
  const dir = join(root,'data'), workspace = join(root,'operator');
  mkdirSync(dir);
  const options = writeFixtureOptions(root);
  const env = localEnv(root,dir,options.source);
  let web, client;
  try {
    web = await startVoucherWeb(repo,root,env);
    const books = await seedVoucherBooks(web);
    client = connectVoucherHost({repo,root,env,web,books,options,workspace,builtin});
    if (builtin) {
      const configuredEndpoint=web.base;
      await web.close();
      web=await startVoucherWeb(repo,root,{...env,WORKBENCH_DATABASE_MODE:'readonly'});
      assert.notEqual(web.base,configuredEndpoint);
    }
    const {items,local} = await observeVoucherPeriod({client,web,env,books,options});
    const completed = items.filter(item => item.wire.result.structuredContent.applied === true);
    assert.deepEqual(new Set(completed.map(item=>item.name)),new Set(voucherPeriodTools));
    for (const {name,args,wire,receipt,webReceipt,host,requests,operations,journal} of completed) {
      assert.deepEqual(requests,builtin?[]:['/agent/model-tools/'+name]);
      const other = builtin ? webReceipt : host.raw;
      assert.deepEqual(other,{status:400,body:{error:'output_policy_ref_unknown'}});
      assert.equal(journal.nativeOperationId,args.operationId);
      assert.equal(operations.length,1);
      assert.equal(operations[0].actor,'agent');
      assert.equal(operations[0].state,'succeeded');
      assert.equal(operations[0].account_set_id,books.owner);
      assert.equal(receipt.status,200,JSON.stringify(receipt));
      assert.match(wire.result.structuredContent.localRef,/^finref_[a-f0-9]{48}$/);
      assert.equal(wire.result.structuredContent.refPersistence,'process_memory');
      assert.equal(receipt.body.ref,wire.result.structuredContent.localRef);
      assert.equal(receipt.body.accountSetId,books.owner);
      assert.equal(receipt.body.operation,name);
    }
    if (builtin) assert.ok(items.every(item=>item.requests.length===0));
    const first = items[0];
    assert.equal(first.receipt.body.value.entries[0].debit,27.5);
    assert.equal(local[0].status,200);
    assert.equal(local[0].body.value,27.5);
    assert.deepEqual(local.slice(1).map(item=>[item.status,item.body.error]),[
      [400,'output_policy_ref_cross_account'],
      [400,'output_policy_ref_binding_mismatch'],
      [400,'output_policy_channel_untrusted'],
    ]);
    const observer = await startVoucherWeb(repo,root,{...env,WORKBENCH_DATABASE_MODE:'readonly'});
    try {
      for (const item of completed) {
        const external = await readRestartedVoucherRef(observer,item);
        assert.deepEqual(external,{status:400,body:{error:'output_policy_ref_unknown'}});
      }
      await readCommittedVoucherRecords(observer,env.FINANCE_DATABASE_PATH,books,completed);
    } finally { await observer.close(); }
    await client.close();
    await web.close();
    web = undefined;
    web = await startVoucherWeb(repo,root,env);
    for (const item of completed) {
      const expired = await readRestartedVoucherRef(web,item);
      assert.deepEqual(expired,{status:400,body:{error:'output_policy_ref_unknown'}});
    }
    await readCommittedVoucherRecords(web,env.FINANCE_DATABASE_PATH,books,completed);
  } finally {
    await client?.close();
    await web?.close();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});
