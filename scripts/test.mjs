import { spawnSync } from 'node:child_process';
import path from 'node:path';

const tests = ['storage','headless','vault','plugin-oauth', 'host-upgrade', 'files', 'web', 'clients', 'portable', 'plugins', 'batch-upgrade','image-upgrade','file-upgrade','job-upgrade','path-upgrade','integration-upgrade'];
if (process.platform === 'win32') tests.push('jobs', 'long', 'more', 'open', 'tunnel', 'browser', 'panel');
if (process.argv.includes('--desktop') && process.platform === 'win32') tests.push('desktop');
const result = spawnSync(process.execPath, ['--test', '--test-concurrency=3', ...tests.map(t => 'test/' + t + '.test.mjs')], {
  cwd: path.join(import.meta.dirname, '../hub'), stdio: 'inherit'
});
process.exitCode = result.status ?? 1;
