// 外层持锁者追加自己的提交校验。嵌套作用域保留每一层校验，退出时恢复原状态。
const checks = new WeakMap();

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
  for (let current = checks.get(db); current; current = current.parent) current.verify();
}
