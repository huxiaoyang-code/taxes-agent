import assert from 'node:assert/strict';
import test from 'node:test';
import {assertOfflineVatHistoryCodeCurrent} from '../server/offline-vat-history-code.mjs';
import {assertOfflineVatPairCodeCurrent} from '../server/offline-vat-pair-code.mjs';
import {assertVatCodeBinding} from './helpers/offline-vat-code-binding.mjs';

for (const [kind,read] of Object.entries({history:assertOfflineVatHistoryCodeCurrent,pair:assertOfflineVatPairCodeCurrent})) {
  test(kind+' 底稿逐文件核对封条，原件核验代码被替换或重名均会被发现',() => {
    const binding = read();
    assertVatCodeBinding(binding,kind);
    const selected = binding.files.findIndex(file => file.name === 'source-read-plan.mjs');
    assert.ok(selected >= 0);
    const duplicate = structuredClone(binding);
    duplicate.files[selected] = duplicate.files.find(file => file.name === 'bank-import.mjs');
    assert.throws(() => assertVatCodeBinding(duplicate,kind),{code:'ERR_ASSERTION'});
    const changed = structuredClone(binding);
    changed.files[selected].sha256 = '0'.repeat(64);
    assert.throws(() => assertVatCodeBinding(changed,kind),{code:'ERR_ASSERTION'});
  });
}
