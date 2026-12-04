import assert from 'node:assert/strict';
import test from 'node:test';
import {hasUnsupportedMoneyUnit} from '../server/source-read-plan.mjs';

test('核验的是金额尺度，同张单据上的计量单位、精度和空缺各自保留',() => {
  for (const [context, invalid, valid] of [
    ['text',['本结单所有发生金额的金额单位：万元','单位：万元','单位：万','本页金额均以分为单位',
      '开票金额和单价的单位均为千元','记账本位币：卢布'],
      ['单位：件','数量单位：千克','金额单位：人民币（元）','金额单位：元（列至角分）',
        '金额单位：元，数量以万件计','本方单位名称：合成有限公司']],
    ['money',['实际支付（万元）','交易额（分）','余额 USD','税额（%）','574.20角'],
      ['金额（人民币元）','含税单价（元/件）','实际收付数','12.87']],
    ['unit',['万元','分','人民币（万元）','元或分','万元（列至角分）','每千元'],
      ['元（列至角分）','人民币元（计至角分）','CNY','人民币（元）','']],
    ['currency',['USD','卢布','CNY/USD'],['人民币','RMB','CNY','']],
  ]) {
    for (const value of invalid) assert.equal(hasUnsupportedMoneyUnit(value,context),true,value);
    for (const value of valid) assert.equal(hasUnsupportedMoneyUnit(value,context),false,value);
  }
});
