import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function pageConnection(child, userDir, url) {
  const portFile = join(userDir, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !existsSync(portFile) && child.exitCode === null; i++) await delay(100);
  const [port] = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  const base = 'http://127.0.0.1:' + port;
  const target = await (await fetch(base + '/json/new?' + encodeURIComponent(url), { method: 'PUT' })).json();
  const info = await (await fetch(base + '/json/version')).json();
  const websocket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((yes, no) => { websocket.addEventListener('open', yes, { once: true }); websocket.addEventListener('error', no, { once: true }); });
  let sequence = 0;
  async function evaluate(expression) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { websocket.removeEventListener('message', receive); reject(Error('Chromium 脚本超时')); }, 20000);
      function receive(event) {
        const message = JSON.parse(event.data);
        if (message.id !== id) return;
        clearTimeout(timer);
        websocket.removeEventListener('message', receive);
        if (message.error || message.result?.exceptionDetails) reject(Error(JSON.stringify(message.error ?? message.result.exceptionDetails)));
        else resolve(message.result.result.value);
      }
      websocket.addEventListener('message', receive);
      websocket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
  }
  return { evaluate, close: () => websocket.close(), version: info.Browser };
}


export async function openTraceBrowser(chromePath, userDir, url) {
  const child = spawn(chromePath, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + userDir,
    '--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-default-browser-check', 'about:blank'],
    { stdio: 'ignore', windowsHide: true });
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  async function stop() {
    if (child.exitCode === null) child.kill();
    await exited;
  }
  try {
    const browser = await pageConnection(child, userDir, url);
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        if (await browser.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState !== 'loading'`)) {
          return { ...browser, close: async () => { browser.close(); await stop(); } };
        }
      } catch (error) {
        if (!/context was destroyed|Cannot find context/.test(error.message)) throw error;
      }
      await delay(50);
    }
    browser.close();
    throw Error('Chromium 未完成本机页面导航');
  } catch (error) { await stop(); throw error; }
}