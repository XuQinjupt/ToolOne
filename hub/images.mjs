import { ai } from './ai-language.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WIN, MAC, HUB, UserError } from './config.mjs';

function failure(code = 'IMAGE_SANITIZE_FAILED') {
  const errors = {
    IMAGE_LIMIT: ai('图片大小或像素数量超限。', 'Image size or pixel count exceeds the limit.'),
    IMAGE_INVALID: ai('无法作为图片打开。请检查图片格式与本机解码器。', 'Cannot open image. Check its format and the local decoder.'),
    IMAGE_SANITIZE_FAILED: ai('无法安全清理图片或处理超时，未返回原图。', 'Image cleanup failed or timed out. Original image withheld.')
  };
  const message = errors[code] || errors.IMAGE_SANITIZE_FAILED;
  return Object.assign(new UserError('[' + code + '] ' + message), { code });
}
function execute(exe, args, signal, input, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, { signal, windowsHide: true, maxBuffer: 22_000_000, env, killSignal: 'SIGKILL' },
      (error, out) => error ? reject(failure()) : resolve(out));
    child.stdin.on('error', () => {}); // execFile reports a failed or terminated worker.
    child.stdin.end(input);
  });
}
// Platform codecs bridge BMP/ICO and HEIC when the local OS supports them.
// Their temporary PNG still passes through the same metadata boundary.
async function nativeDecode(source, type, signal) {
  if (!WIN && !MAC) throw failure('IMAGE_INVALID');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolone-preview-'));
  try {
    const file = path.join(dir, 'source.' + type), dest = path.join(dir, 'pixels.png');
    await fs.writeFile(file, source, { mode: 0o600, flag: 'wx', signal });
    let dims;
    if (WIN) {
      const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const out = await execute(ps, ['-NoProfile','-NonInteractive','-STA','-ExecutionPolicy','Bypass','-File',path.join(HUB, 'image.ps1')],
        signal, undefined, { ...process.env, TOOLONE_IMG: file, TOOLONE_PNG: dest });
      if (out.trim() === 'LIMIT') throw failure('IMAGE_LIMIT');
      if (!/^\d+ \d+$/.test(out.trim())) throw failure('IMAGE_INVALID');
      dims = out.trim().split(' ').map(Number);
    } else {
      const info = await execute('/usr/bin/sips', ['-g','pixelWidth','-g','pixelHeight',file], signal);
      dims = ['pixelWidth','pixelHeight'].map(k => Number(info.match(new RegExp(k + ':\\s*(\\d+)'))?.[1]));
      if (!dims.every(n => n > 0)) throw failure('IMAGE_INVALID');
      if (dims[0] * dims[1] > 40_000_000) throw failure('IMAGE_LIMIT');
      await execute('/usr/bin/sips', ['-s','format','png',file,'--out',dest], signal);
    }
    if ((await fs.stat(dest)).size > 200 * 1048576) throw failure('IMAGE_LIMIT');
    return { pixels: await fs.readFile(dest, { signal }), dims };
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
  }
}
let running = 0;
export async function sanitizeImage(source, { maxEdge = 2000, timeout = 20000, signal } = {}) {
  if (!Buffer.isBuffer(source) || !source.length) throw failure('IMAGE_INVALID');
  if (source.length > 200 * 1048576 || running >= 4) throw failure('IMAGE_LIMIT');
  if (signal?.aborted || timeout <= 0) throw failure();
  const deadline = AbortSignal.timeout(timeout);
  const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
  running++;
  try {
    const type = source.toString('ascii', 0, 2) === 'BM' ? 'bmp'
      : source.length >= 6 && source.readUInt32BE(0) === 256 ? 'ico'
      : /^ftyp(?:heic|heix|hevc|hevx|mif1|msf1)/.test(source.toString('ascii', 4, 12)) ? 'heic' : '';
    const native = type ? await nativeDecode(source, type, stop) : null;
    const json = await execute(process.execPath, [path.join(HUB, 'image-worker.mjs'), String(maxEdge)], stop, native?.pixels ?? source);
    const result = JSON.parse(json);
    if (result.error) throw failure(result.error);
    if (!result.block?.data || !result.privacy?.metadataCleared || stop.aborted) throw failure();
    if (native) result.original = { width: native.dims[0], height: native.dims[1], format: type };
    return result;
  } catch (e) {
    if (stop.aborted) throw failure();
    throw e instanceof UserError ? e : failure();
  } finally { running--; }
}
