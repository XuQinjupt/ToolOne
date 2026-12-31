import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { base, root, data } from './setup.mjs';

const { config, saveConfig, scope, WIN, HOME } = await import('../config.mjs');
const {
  resolve, resolveLocal, label, fileMask, FILE_PATH_MASK,
  mappingRoots, validateMappings, testMapping, mappingStatus
} = await import('../paths.mjs');

const second = path.join(base, '另一个 项目');
const target = path.join(root, '源码');
const restricted = path.join(root, '另一个目录');
const targetFile = path.join(target, 'index.txt');
for (const dir of [second, target, restricted]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(targetFile, 'local file');

const configure = patch => saveConfig({
  roots: [root, second], mode: 'auto', mask: true, allFiles: false, pathMappings: [], ...patch
});
const ids = records => records.map(({ root, id }) => ({ root, id }));
const mapping = (targetRootId, patch = {}) => ({
  id: 'source', sourceStyle: 'posix', sourcePrefix: '/container/project',
  targetRootId, targetSubdir: '源码', ...patch
});
function saveRules(...rules) {
  const descriptors = mappingRoots();
  saveConfig({ rootBindings: ids(descriptors), pathMappings: validateMappings(rules, descriptors) });
}
const grant = (id, perm, fn) => scope.run({ grant: id, perm }, fn);

test('queued writes and directory operations reject changed mappings even with both roots writable', async () => {
  const files = await import('../files.mjs');
  configure();
  const [a, b] = mappingRoots();
  saveRules(mapping(a.id));
  const queued = [
    files.write('test', { path: '/container/project/queued.txt', content: 'a' }),
    files.manage('test', { operations: [{ action: 'mkdir', path: '/container/project/queued-dir' }] })
  ];
  saveRules(mapping(b.id, { targetSubdir: '' }));
  await Promise.all(queued.map(task => assert.rejects(task, /ACCESS_CHANGED/)));
  for (const dir of [target, second]) for (const name of ['queued.txt', 'queued-dir'])
    assert.equal(fs.existsSync(path.join(dir, name)), false);
  configure();
});

test('legacy configuration, draft validation and path preview leave config unchanged', () => {
  const filename = path.join(data, 'config.json');
  const legacy = JSON.stringify({ roots: [root, second], mode: 'auto' }, null, 2);
  fs.writeFileSync(filename, legacy);
  const descriptors = mappingRoots();
  const draft = validateMappings([mapping(descriptors[0].id)], descriptors);
  assert.equal(resolve('.'), root);
  assert.equal(testMapping('/container/project/index.txt', draft, descriptors).destination, targetFile);
  assert.equal(label(root), '.');
  assert.equal(fs.readFileSync(filename, 'utf8'), legacy);
  assert.deepEqual(config().rootBindings, []);
});

test('path mapping uses the longest complete prefix and keeps drive letters distinct', () => {
  configure();
  const [a, b] = mappingRoots();
  saveRules(mapping(a.id), mapping(b.id, { id: 'nested', sourcePrefix: '/container/project/nested', targetSubdir: '' }),
    mapping(a.id, { id: 'windows', sourceStyle: 'win32', sourcePrefix: 'Z:/External/Project/' }));
  assert.equal(resolve('/container/project/index.txt'), targetFile);
  assert.equal(resolve('/container/project/nested/file.txt'), path.join(second, 'file.txt'));
  assert.equal(resolve(String.raw`z:\external\PROJECT\index.txt`), targetFile);
  assert.throws(() => resolve('/container/project-other/index.txt'), { name: 'Error' });
  assert.throws(() => resolve('Y:/External/Project/index.txt'));
  assert.throws(() => resolve('/container/project/nested/../index.txt'), { code: 'PATH_NOT_AVAILABLE' });
  assert.throws(() => resolve('/container/project/./index.txt'), { code: 'PATH_NOT_AVAILABLE' });
  assert.throws(() => validateMappings([mapping(a.id), mapping(b.id, { id: 'copy', sourcePrefix: '/container/project/', targetSubdir: '' })]), /来源目录重复/);
  assert.throws(() => validateMappings([mapping(a.id, { targetSubdir: 'missing' })]), /已存在/);
  assert.throws(() => validateMappings([mapping(a.id, { targetSubdir: '源码/index.txt' })]), /文件夹/);
  assert.throws(() => validateMappings([mapping(a.id, { targetSubdir: '../outside' })]), /已存在/);
});

test('a matching but unauthorized longer rule never falls back to a permitted shorter rule', () => {
  configure();
  const [a, b] = mappingRoots();
  saveRules(mapping(a.id), mapping(b.id, { id: 'nested', sourcePrefix: '/container/project/nested', targetSubdir: '' }));
  grant('limited', () => ({ mode: 'readonly', roots: [target] }), () => {
    assert.equal(resolve('/container/project/index.txt'), targetFile);
    assert.throws(() => resolve('/container/project/nested/file.txt'), { code: 'PATH_NOT_AVAILABLE' });
    assert.throws(() => resolveLocal(path.join(second, 'file.txt'), { anywhere: true }), { code: 'PATH_NOT_AVAILABLE' });
  });
  assert.throws(() => grant('restricted', () => ({ roots: [restricted] }), () => resolve('/container/project/index.txt')), { code: 'PATH_NOT_AVAILABLE' });
});

test('opaque paths round trip escaped punctuation and restrict connection and scope', () => {
  configure();
  const special = path.join(second, '100%20 # 演示.txt');
  fs.writeFileSync(special, 'a');
  let permission = {};
  let firstAlias;
  grant('connection-a', () => permission, () => {
    firstAlias = label(special);
    assert.match(firstAlias, /^toolone-root:\/\/[a-f0-9]{32}\/100%2520%20%23/);
    assert.equal(label(special), firstAlias);
    assert.equal(resolve(firstAlias), special);
    const aliasRoot = firstAlias.split('/').slice(0, 3).join('/');
    for (const suffix of ['/../index.txt', '/%2e%2e/index.txt', '/directory%2Findex.txt', '/%252findex.txt', '/folder%5Cindex.txt', '/file?x=1', '/file#x'])
      assert.throws(() => resolve(aliasRoot + suffix), { code: 'PATH_NOT_AVAILABLE' }, suffix);
    permission = { roots: [second] };
    assert.equal(label(special), '100%20 # 演示.txt');
    assert.throws(() => resolve(firstAlias), { code: 'PATH_NOT_AVAILABLE' });
  });
  grant('connection-b', () => ({}), () => {
    assert.notEqual(label(special), firstAlias);
    assert.throws(() => resolve(firstAlias), { code: 'PATH_NOT_AVAILABLE' });
  });
});

test('internal paths are only verified once and stale root identities stay unavailable', () => {
  configure();
  const [a, b] = mappingRoots();
  const nativeStyle = WIN ? 'win32' : 'posix';
  saveRules(mapping(b.id, { sourcePrefix: target, sourceStyle: nativeStyle, targetSubdir: '' }));
  assert.equal(resolve(targetFile), path.join(second, 'index.txt'));
  assert.equal(resolveLocal(targetFile), targetFile);
  assert.equal(resolve('index.txt', { relativeTo: target }), targetFile);
  saveConfig({ roots: [second, root] });
  assert.equal(resolve(targetFile), path.join(second, 'index.txt'));
  saveConfig({ roots: [root] });
  assert.throws(() => resolve(targetFile), { code: 'PATH_NOT_AVAILABLE' });
  saveConfig({ roots: [root, second] });
  assert.throws(() => resolve(targetFile), { code: 'PATH_NOT_AVAILABLE' });
  assert.equal(mappingStatus()[0].ok, false);
  assert.notEqual(mappingRoots()[1].id, b.id);
});

test('a junction or symlink cannot move the mapped target or its child outside the boundary', t => {
  configure({ allFiles: true });
  const subtree = path.join(target, 'swap');
  const type = WIN ? 'junction' : 'dir';
  try { fs.symlinkSync(restricted, subtree, type); }
  catch (e) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) return t.skip('测试环境不允许创建目录链接');
    throw e;
  }
  try {
    saveRules(mapping(mappingRoots()[0].id));
    assert.throws(() => resolve('/container/project/swap/file.txt', { write: true }), { code: 'PATH_NOT_AVAILABLE' });
    assert.throws(() => validateMappings([mapping(mappingRoots()[0].id, { targetSubdir: '源码/swap' })]), /不能经过链接/);
  } finally { fs.unlinkSync(subtree); }
});

test('file records redact known local paths and credentials while preserving record boundaries', () => {
  configure();
  const synthetic = 'SYNTHETIC_SAMPLE_ALPHA_1234567';
  const input = [
    'root ' + root,
    'other ' + second.replaceAll('\\', '/'),
    'json ' + JSON.stringify(path.join(root, 'child.txt')),
    'Bearer ' + synthetic,
    'prefix -----BEGIN ' + 'PRIVATE KEY-----',
    'placeholder-secret-row',
    '-----END PRIVATE KEY----- suffix',
    'unrelated ' + root + '-suffix'
  ].join('\r\n');
  const safe = fileMask(input);
  assert.equal(safe.split('\r\n').length, input.split('\r\n').length);
  assert.ok(safe.split('\r\n').slice(0, 3).every(line => line.includes(FILE_PATH_MASK)));
  assert.ok(!safe.includes(synthetic));
  assert.ok(!safe.includes('placeholder-secret-row'));
  assert.ok(safe.includes(path.basename(root) + '-suffix'));
  configure({ mask: false });
  const disabled = fileMask([HOME, 'Bearer ' + synthetic, 'tok1_synthetic_config_fixture', 'sk-proj-syntheticSAMPLE123456789'].join('\n'));
  assert.ok(!disabled.includes(HOME));
  assert.ok(!disabled.includes(synthetic));
  assert.ok(!disabled.includes('tok1_'));
  assert.ok(disabled.includes('sk-proj-syntheticSAMPLE123456789'));
});
