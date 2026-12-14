import fs from 'node:fs';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';

// 用内存监听器替代共享会话目录的 socket，并禁止任何网络连接。
const shared = `/tmp/agent-session-${process.getuid()}`;
const original = { mkdirSync: fs.mkdirSync, lstatSync: fs.lstatSync, chmodSync: fs.chmodSync, unlinkSync: fs.unlinkSync };
fs.mkdirSync = (path, ...args) => path === shared ? undefined : original.mkdirSync(path, ...args);
fs.lstatSync = (path, ...args) => path === shared ? { isDirectory: () => true, uid: process.getuid(), mode: 0o700 } : original.lstatSync(path, ...args);
fs.chmodSync = (path, ...args) => String(path).startsWith(`${shared}/`) ? undefined : original.chmodSync(path, ...args);
fs.unlinkSync = (path, ...args) => String(path).startsWith(`${shared}/`) ? undefined : original.unlinkSync(path, ...args);
net.createServer = () => Object.assign(new EventEmitter(), {
  listening: false,
  listen(_path, ready) { this.listening = true; queueMicrotask(ready); return this; },
  close(ready) { this.listening = false; if (ready) queueMicrotask(ready); return this; },
});
net.connect = net.createConnection = () => { throw new Error('network disabled in synthetic test'); };
syncBuiltinESMExports();
