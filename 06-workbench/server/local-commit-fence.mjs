// 外层持锁者追加自己的提交校验。嵌套作用域保留每一层校验，退出时恢复原状态。
import { AsyncLocalStorage } from 'node:async_hooks';

const checks = new WeakMap();
const requests = new AsyncLocalStorage();

// 模型投影在微任务中分派领域函数；同一连接的并发请求各自使用其准入时的工作区身份。
export function withRequestCommitFence(db, verify, work) {
  return requests.run({db, verify}, work);
}

export function withCommitFence(db, verify, work) {
  const parent = checks.get(db);
  const current = {parent, verify};
  checks.set(db, current);
  try {
    return work();
  } finally {
    if (parent) checks.set(db, parent);
    else checks.delete(db);
  }
}

export function assertWriteCommitFence(db) {
  const request = requests.getStore();
  if (request?.db === db) request.verify();
  for (let current = checks.get(db); current; current = current.parent) current.verify();
}
