import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, relative, sep } from 'node:path';
import { readPlanError, sourceReadDigest } from './source-read-plan.mjs';

export function readLocalSource(path, maxBytes = 24 * 1024 * 1024, {root,rejectLinks = false} = {}) {
  let fd;
  try {
    const selected = realpathSync.native(path);
    if (root) {
      const within = relative(realpathSync.native(root),selected);
      if (!within || isAbsolute(within) || within === '..' || within.startsWith('..'+sep)) throw readPlanError();
    }
    if (rejectLinks && lstatSync(path).isSymbolicLink()) throw readPlanError();
    fd = openSync(selected,'r');
    const before = fstatSync(fd,{bigint:true});
    if (!before.isFile() || before.size <= 0 || before.size > maxBytes || ((root || rejectLinks) && before.nlink !== 1n)) throw readPlanError();
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd,bytes,offset,bytes.length-offset,null);
      if (!count) throw readPlanError();
      offset += count;
    }
    const after = lstatSync(realpathSync.native(path),{bigint:true});
    if (realpathSync.native(path) !== selected || after.dev !== before.dev || after.ino !== before.ino ||
        after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw readPlanError();
    return {bytes,extension:extname(path).toLowerCase(),sha256:sourceReadDigest(bytes)};
  } catch {
    throw readPlanError('source_read_file_unavailable');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readLocalPlan(path, options) {
  const {bytes,sha256} = readLocalSource(path,1024*1024,options);
  try { return {plan:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)),sha256,bytes}; }
  catch { throw readPlanError(); }
}
