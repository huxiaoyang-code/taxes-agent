#!/usr/bin/env node
// 保留既有 stdio 入口，在独立进程中运行财税服务以观察异常退出。
import { fileURLToPath } from 'node:url';
import { runSupervisedStdio } from './stdio-supervisor.mjs';

const exitCode = await runSupervisedStdio(fileURLToPath(new URL('./server-runtime.mjs', import.meta.url)));
if (exitCode === null) await import('./server-runtime.mjs');
else process.exitCode = exitCode;
