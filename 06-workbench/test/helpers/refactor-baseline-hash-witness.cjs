// 合成重放专用旁路记录。保留真实 SHA-256 的输入字节，验证端在另一进程重新计算。
const crypto = require('node:crypto');
const fs = require('node:fs');
const {join} = require('node:path');
const {syncBuiltinESMExports} = require('node:module');
const root = process.env.STEP0_HASH_WITNESSES;
if (!root || !process.env.STEP0_FIXTURE_STAGE) throw Error('只允许在合成重放中记录摘要来源');
const create = crypto.createHash, saved = new Set();
crypto.createHash = function(algorithm,...options) {
  const hash = create.call(this,algorithm,...options);
  if (algorithm.toLowerCase() !== 'sha256') return hash;
  const update = hash.update, finish = hash.digest, chunks = [];
  hash.update = function(value,encoding) {
    const result = update.call(this,value,encoding);
    const bytes = typeof value === 'string' ? Buffer.from(value,encoding) :
      Buffer.from(new Uint8Array(value.buffer,value.byteOffset,value.byteLength));
    chunks.push(bytes);
    return result;
  };
  hash.digest = function(encoding) {
    const result = finish.call(this,encoding);
    const hex = Buffer.isBuffer(result) ? result.toString('hex') : Buffer.from(result,encoding).toString('hex');
    if (!saved.has(hex)) {
      const path = join(root,hex);
      try {fs.writeFileSync(path,Buffer.concat(chunks),{flag:'wx'});}
      catch (error) {if (error.code!=='EEXIST') throw error;}
      saved.add(hex);
    }
    return result;
  };
  return hash;
};
syncBuiltinESMExports();
