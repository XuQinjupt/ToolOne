// Every test file gets its own data folder and shared folder under the temp directory.
import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
// Windows hosted runners may expose an 8.3 alias for the temporary directory.
// Use its canonical path in both the fixture process and spawned services.
if(process.platform==='win32')process.env.TEMP=process.env.TMP=fs.realpathSync.native(os.tmpdir());
export const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hubtest-')));
export const root = path.join(base, '项目 一'), outside = path.join(base, 'outside'), data = path.join(base, 'data');
for (const d of [root, outside, data]) fs.mkdirSync(d);
export const setConfig = c => fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ roots: [root], ...c }));
setConfig({ mode: 'auto' });
process.env.TOOLONE_DATA = data;
delete process.env.TOOLONE_VAULT_KEY_FILE;
if(process.platform!=='win32'){
  const file=path.join(base,'vault-key');
  fs.writeFileSync(file,randomBytes(32).toString('hex'),{mode:0o600});
  process.env.TOOLONE_VAULT_KEY_FILE=file;
}
process.env.TOOLONE_NO_DIALOG = '1';
process.env.TOOLONE_SEARCH_MS = '4000';
export const put = (f, s) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); };
export const get = f => fs.readFileSync(path.join(root, f), 'utf8');
export const has = f => fs.existsSync(path.join(root, f));
process.on('exit', () => { try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} });
