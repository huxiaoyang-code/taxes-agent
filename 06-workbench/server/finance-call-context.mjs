// 每次调用的记录和注记写入函数随同一个异步上下文传递。
import {AsyncLocalStorage} from 'node:async_hooks';

const calls = new AsyncLocalStorage();

export function runInFinanceCall(reference, annotate, action) {
  return calls.run({reference, annotate}, action);
}

export function currentFinanceCall() {
  return calls.getStore()?.reference ?? null;
}

export function annotateFinanceCall(values) {
  const call = calls.getStore();
  return call ? call.annotate(call.reference, values) : false;
}
