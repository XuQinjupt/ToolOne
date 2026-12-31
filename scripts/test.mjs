import { spawnSync } from 'node:child_process';
import path from 'node:path';

const tests = ['storage','headless','vault','plugin-oauth', 'host-upgrade', 'files', 'web', 'clients', 'portable', 'plugins', 'batch-upgrade','image-upgrade','file-upgrade','job-upgrade','path-upgrade','integration-upgrade'];
if (process.platform === 'win32') tests.push('jobs', 'long', 'more', 'open', 'tunnel', 'browser', 'panel');
if (process.argv.includes('--desktop') && process.platform === 'win32') tests.push('desktop');
// The portable suite starts independent MCP processes. Run it separately
// on Windows so the shell verification does not contend with browser tests.
const groups = process.platform === 'win32'
  ? [['portable'], tests.filter(t => t !== 'portable')] : [tests];
for (const group of groups) {
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=3', ...group.map(t => 'test/' + t + '.test.mjs')], {
    cwd: path.join(import.meta.dirname, '../hub'), stdio: 'inherit'
  });
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}
