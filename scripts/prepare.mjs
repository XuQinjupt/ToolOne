// Run before importing the hub. No runtime dependency is required by this check.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || major === 22 && minor < 12) {
  console.error('ToolOne 需要 Node.js 22.12.0 或更新版本。当前为 ' + process.version);
  process.exit(1);
}
const hub = fileURLToPath(new URL('../hub/', import.meta.url));
const packages = JSON.parse(fs.readFileSync(path.join(hub, 'package-lock.json'))).packages;
const ready = Object.entries(packages).every(([name, info]) => {
  if (!name || info.optional) return true;
  try { return JSON.parse(fs.readFileSync(path.join(hub, name, 'package.json'))).version === info.version; }
  catch { return false; }
});
// Platform-specific Sharp binaries are optional in the cross-platform lock file.
// Probe in a child so an incompatible native module cannot crash the launcher.
const codecReady = () => spawnSync(process.execPath, ['-e', "require('sharp')"], {
  cwd: hub, windowsHide: true, timeout: 15000, stdio: 'ignore'
}).status === 0;
if (!ready || !codecReady()) {
  console.error('首次使用或依赖已变动，正在安装组件…');
  const win = process.platform === 'win32';
  const args = ['ci', '--include=optional', '--ignore-scripts', '--no-audit', '--no-fund'];
  const result = spawnSync(win ? process.env.ComSpec || 'cmd.exe' : 'npm',
    win ? ['/d', '/c', 'npm.cmd', ...args] : args, { cwd: hub, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error('安装失败，请检查 npm、网络和解压目录的写入权限。');
    process.exit(1);
  }
  if (!codecReady()) {
    console.error('本机图片组件无法加载。请核对 Node.js 版本、系统架构及 npm 可选依赖，重新安装后再试。');
    process.exit(1);
  }
}
