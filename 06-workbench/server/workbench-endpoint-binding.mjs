// 只有实际监听的工作台能登记本次打开的文件。宿主在本机查这份启动回执，业务请求不经过工作台。
import { randomBytes } from 'node:crypto';
import { mkdirSync, lstatSync, statSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';

const mismatch = () => Object.assign(new Error('finance_workbench_database_mismatch'), {code:'finance_workbench_database_mismatch'});
const restartRequired = () => Object.assign(new Error('finance_workbench_restart_required'), {code:'finance_workbench_restart_required'});
const receiptName = /^([1-9]\d*)-[0-9a-f]{32}\.json$/;

function portDirectory(port) {
  const user = userInfo();
  // 两个启动终端可以各自重设 TEMP；账库配对必须仍在同一个操作系统用户范围内。
  const root = process.platform === 'win32'
    ? join(user.homedir, 'AppData', 'Local', 'Temp', 'finance-workbench-endpoints')
    : join('/tmp', 'finance-workbench-endpoints-' + user.uid);
  return {root, portDir:join(root, String(port))};
}

function checkDirectory(path, create) {
  if (create) {
    try { mkdirSync(path, {mode:0o700}); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const info = lstatSync(path, {throwIfNoEntry:false});
  if (!info) return false;
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) throw mismatch();
  return true;
}

function physicalFile(path) {
  const stat = statSync(path, {bigint:true});
  if (!stat.isFile() || stat.ino === 0n) throw mismatch();
  return [stat.dev.toString(), stat.ino.toString()];
}

function mainFile(db) {
  return db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
}

function liveReceipt(path, filename) {
  const match = receiptName.exec(filename);
  if (!match) return false;
  try { process.kill(Number(match[1]), 0); }
  catch (error) { if (error.code === 'ESRCH') return false; if (error.code !== 'EPERM') throw error; }
  const file = lstatSync(path, {throwIfNoEntry:false});
  if (!file) return false;
  if (!file.isFile() || file.size > 512 || file.nlink !== 1) throw mismatch();
  return true;
}

export function registerWorkbenchEndpoint(address, db, {boundModelQueries = false} = {}) {
  const file = physicalFile(mainFile(db));
  const {root, portDir} = portDirectory(address.port);
  checkDirectory(root, true);
  checkDirectory(portDir, true);
  // 同端口重启时只回收已退出进程的旧回执，每个在用进程只删除自己的编号。
  for (const name of readdirSync(portDir)) {
    if (!receiptName.test(name)) continue;
    const path = join(portDir, name);
    if (!liveReceipt(path, name)) {
      try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  const path = join(portDir, process.pid + '-' + randomBytes(16).toString('hex') + '.json');
  const pending = path + '.tmp';
  writeFileSync(pending, JSON.stringify({address:address.address, file, ...(boundModelQueries && {boundModelQueries:true})}), {flag:'wx', mode:0o600});
  try { renameSync(pending, path); }
  catch (error) { unlinkSync(pending); throw error; }
  return () => { try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
}

function loopbackAddresses(endpoint) {
  if (endpoint.hostname === 'localhost') return ['127.0.0.1', '::1'];
  if (endpoint.hostname === '[::1]') return ['::1'];
  if (endpoint.hostname === '127.0.0.1') return ['127.0.0.1'];
  throw mismatch();
}

function registeredAddresses(endpoint, databasePath) {
  const addresses = loopbackAddresses(endpoint);
  const verified = new Map();
  const {root, portDir} = portDirectory(endpoint.port || 80);
  if (!checkDirectory(root, false) || !checkDirectory(portDir, false)) return verified;
  for (const name of readdirSync(portDir)) {
    const path = join(portDir, name);
    if (!liveReceipt(path, name)) continue;
    let receipt;
    try { receipt = JSON.parse(readFileSync(path, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw mismatch(); }
    if (!receipt || typeof receipt.address !== 'string' || !Array.isArray(receipt.file)) throw restartRequired();
    const matching = addresses.filter(address => address === receipt.address || receipt.address === '::' ||
      (address === '127.0.0.1' && receipt.address === '0.0.0.0'));
    if (!matching.length) continue;
    let file;
    try { file = physicalFile(databasePath); } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        throw Object.assign(new Error('finance_target_database_invalid'), {code:'finance_target_database_invalid'});
      }
      throw mismatch();
    }
    if (receipt.file.length !== 2 || file[0] !== receipt.file[0] || file[1] !== receipt.file[1]) throw mismatch();
    for (const address of matching) verified.set(address, verified.get(address) !== false && receipt.boundModelQueries === true);
  }
  return verified;
}

// 工具发现可以离线。启动时仅核对已经由工作台登记的文件。
export function assertWorkbenchFile(apiBase, databasePath) {
  registeredAddresses(new URL(apiBase), databasePath);
}

function hasListener(host, port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({host, port});
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', error => {
      if (error.code === 'ECONNREFUSED' || error.code === 'EAFNOSUPPORT' || error.code === 'EADDRNOTAVAIL') resolve(false);
      else reject(restartRequired());
    });
    socket.setTimeout(1000, () => { socket.destroy(); reject(restartRequired()); });
  });
}

// 无回执时只检查回环端口是否在监听，不发送 HTTP、凭据或业务数据。
// 离线期间旧工作台也可能启动，因此不能把“没有监听”缓存到下次调用。
export async function checkWorkbenchBinding(apiBase, databasePath, {readQuerySupport = false} = {}) {
  const endpoint = new URL(apiBase);
  const verified = registeredAddresses(endpoint, databasePath);
  for (const address of loopbackAddresses(endpoint)) {
    if (verified.has(address)) continue;
    if (await hasListener(address, Number(endpoint.port || 80))) {
      const registered = registeredAddresses(endpoint, databasePath);
      if (!registered.has(address)) throw restartRequired();
      verified.set(address, registered.get(address));
    }
  }
  const online = verified.size > 0;
  return readQuerySupport ? {online, boundModelQueries:online && [...verified.values()].every(Boolean)} : online;
}

export function assertWorkbenchDatabase(apiBase, db) {
  assertWorkbenchFile(apiBase, mainFile(db));
}
