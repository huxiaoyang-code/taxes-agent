// 仅由基线脚本预加载到合成子进程，固定会写入凭证、操作回执和引用的时钟与 UUID。
const crypto = require('node:crypto');
const {syncBuiltinESMExports} = require('node:module');
const stage = process.env.STEP0_FIXTURE_STAGE;
if (!stage) throw Error('缺少合成对账场景');
const instant = Date.parse('2026-03-31T08:09:10.000Z');
const NativeDate = Date;
// 调用耗时进入审计哈希，合成资料中的两次读数相隔 1ms。
let tick = 0;
Object.defineProperty(performance, 'now', {value: () => ++tick});
global.Date = new Proxy(NativeDate, {
  apply() { return new NativeDate(instant).toString(); },
  construct(target, args, newTarget) { return Reflect.construct(target, args.length ? args : [instant], newTarget); },
  get(target, key) { return key === 'now' ? () => instant : Reflect.get(target, key); }
});
let serial = 0;
crypto.randomUUID = () => {
  const bytes = crypto.createHash('sha256').update(stage + '/' + ++serial).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8),hex.slice(8, 12),hex.slice(12, 16),hex.slice(16, 20),hex.slice(20)].join('-');
};
syncBuiltinESMExports();
