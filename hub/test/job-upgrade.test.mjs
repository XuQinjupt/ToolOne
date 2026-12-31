import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { data, root } from './setup.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const { call } = await import('../tools.mjs');
const { scope, WIN } = await import('../config.mjs');
const jobs = await import('../jobs.mjs');
const { boundedProbe, observeJob } = await import('../descendants.mjs');
const commands = (name, args) => call(name, args, 'job-upgrade');
const processTool = args => commands('process', args);
const start = (command, options = {}) => commands('run_command', { command, shell: 'node', wait: 10, ...options });
const manual = () => jobs.run('job-upgrade', { command: 'test', launch() {}, free: true });
const resultText = r => JSON.stringify(r);
const read = (job, options = {}) => processTool({ action: 'read', job, wait: 0, ...options });
const many = (jobs, options = {}) => processTool({ action: 'wait_many', jobs, wait: 0, ...options });

test('split streams preserve UTF-16 offsets and support repeatable explicit pages', async () => {
  const r = await start("process.stdout.write('你😀\\n'); process.stderr.write('diagnostic\\n');", { outputMode: 'both' });
  assert.equal(r.isError, undefined, resultText(r));
  const { job, streams, streamsAvailable } = r.structuredContent;
  assert.equal(streamsAvailable, true);
  assert.equal(streams.stdout.output, '你😀\n');
  assert.equal(streams.stdout.nextOffset, 4);
  assert.equal(streams.stderr.output, 'diagnostic\n');
  const options = { offsets: { stdout: 1, stderr: 3 } };
  const first = await read(job, options), second = await read(job, options);
  assert.deepEqual(first.structuredContent, second.structuredContent);
  assert.equal(first.structuredContent.streams.stdout.output, '😀\n');
  assert.equal(first.structuredContent.streams.stderr.output, 'gnostic\n');
  assert.equal((await read(job, { from: 0, outputMode: 'separate' })).isError, true);
  assert.equal((await read(job, { outputMode: 'combined', offsets: { stdout: 0 } })).isError, true);
});

test('split reads do not consume the default combined cursor', async () => {
  const j = manual();
  jobs.push(j, 'combined only');
  jobs.settle(j, 'done', 0);
  const split = await read(j.id, { outputMode: 'separate' });
  assert.equal(split.structuredContent.streamsAvailable, false);
  assert.equal(split.structuredContent.page.output, 'combined only');
  assert.equal((await read(j.id)).structuredContent.page.output, 'combined only');
});

const fakeRing = () => ({ id: 'jfixture', out: '', tags: '', dropped: 0, seen: 0, totals: { o: 0, e: 0 },
  streamSeen: { o: 0, e: 0 }, watch: new Set(), status: 'running' });
const bothPages = j => jobs.page(j, 0, { outputMode: 'both', offsets: { stdout: 0, stderr: 0 } });

test('partial credentials are concealed before their terminator arrives, including interleaved channels', () => {
  const j = fakeRing();
  jobs.push(j, 'Bearer FAKE_1234', 'stdout');
  assert.doesNotMatch(resultText(bothPages(j)), /FAKE_1234/);
  jobs.push(j, 'warning ', 'stderr');
  jobs.push(j, 'ATTACHED_WORD', 'stdout');
  const next = bothPages(j);
  assert.doesNotMatch(resultText(next), /ATTACHED_WORD/);
  assert.match(next.streams.stderr.output, /warning/);
  assert.equal(next.streams.stdout.total, 'Bearer FAKE_1234ATTACHED_WORD'.length);
});

test('buffer eviction retains redaction state and correct absolute offsets', () => {
  const j = fakeRing();
  jobs.push(j, 'Bearer ' + 'Z'.repeat(2_000_800), 'stdout');
  const r = bothPages(j);
  assert.equal(r.cursor.offset, 807);
  assert.equal(r.streams.stdout.offset, 807);
  assert.equal(r.streams.stdout.output.length, 24000);
  assert.doesNotMatch(r.streams.stdout.output + r.cursor.output, /ZZZZ/);
  jobs.push(j, '\nvisible', 'stdout');
  const tail = jobs.page(j, 2_000_804, { outputMode: 'both', offsets: { stdout: 2_000_804 } }).streams.stdout;
  assert.equal(tail.output.endsWith('\nvisible'), true);
});

test('history stores one shared UTF-16 tail and reads back the channel index', async () => {
  const r = await start("process.stdout.write('甲'.repeat(128000)); process.stderr.write('乙'.repeat(128000));", { saveOutput: true });
  assert.equal(r.isError, undefined, resultText(r));
  const { job } = r.structuredContent, dir = path.join(data, 'jobs');
  const file = path.join(dir, fs.readdirSync(dir).find(n => n.endsWith(job + '.json')));
  const raw = fs.readFileSync(file, 'utf8'), saved = JSON.parse(raw);
  assert.equal(saved.version, 1);
  assert.equal(saved.out.length, 128000);
  assert.equal(saved.total, 256000);
  assert.ok(Buffer.byteLength(raw) < 850000);
  assert.deepEqual(saved.channelTotals, { o: 128000, e: 128000 });
  jobs.jobs.delete(job);
  const restored = await read(job, { from: 0, outputMode: 'both', offsets: { stdout: 0, stderr: 0 } });
  assert.equal(restored.isError, undefined, resultText(restored));
  assert.equal(restored.structuredContent.jobs[0].archived, true);
  const { page, streams } = restored.structuredContent;
  assert.equal(page.offset, 128000);
  assert.equal(streams.stdout.total, 128000);
  assert.equal(streams.stderr.total, 128000);
  assert.match(streams.stdout.output, /^甲*$/);
  assert.match(streams.stderr.output, /^乙*$/);
  delete saved.channels; delete saved.channelTotals;
  fs.writeFileSync(file, JSON.stringify(saved));
  const legacy = await read(job, { from: 128000, outputMode: 'both' });
  assert.equal(legacy.structuredContent.streamsAvailable, false);
  assert.equal(legacy.structuredContent.page.output, page.output);
});

test('wait_many keeps request order, separates any/all, and reports unsuccessful jobs', async () => {
  const a = manual(), b = manual();
  try {
    jobs.push(a, 'first output');
    const pending = many([b.id, a.id], { waitMode: 'any', wait: 4 });
    assert.ok(a.watch.size && b.watch.size);
    jobs.settle(a, 'done', 0);
    const r = (await pending).structuredContent;
    assert.equal(r.status, 'ok');
    assert.equal(r.satisfied, true);
    assert.equal(r.timedOut, false);
    assert.equal(r.completed, 1);
    assert.equal(r.pending, 1);
    assert.deepEqual(r.results.map(x => x.job), [b.id, a.id]);
    assert.equal(r.results[1].page.output, 'first output');
    assert.equal(a.seen, 0);
    assert.equal(a.watch.size + b.watch.size, 0);

    const snapshot = (await many([b.id, a.id], { waitMode: 'all' })).structuredContent;
    assert.equal(snapshot.status, 'pending');
    assert.equal(snapshot.timedOut, false);
    const overdue = (await many([b.id, a.id], { waitMode: 'all', wait: 1 })).structuredContent;
    assert.equal(overdue.satisfied, false);
    assert.equal(overdue.timedOut, true);
    assert.equal(b.watch.size, 0);

    jobs.settle(b, 'done', 2);
    const last = await many([b.id, a.id], { waitMode: 'all' });
    assert.equal(last.isError, true);
    assert.equal(last.structuredContent.status, 'failed');
    assert.equal(last.structuredContent.satisfied, true);
    assert.equal(last.structuredContent.failed, 1);
    assert.equal(last.structuredContent.results[0].exitCode, 2);
  } finally {
    jobs.settle(a, 'done', 0);
    jobs.settle(b, 'done', 0);
  }
});

test('wait_many rejects hidden IDs, malformed cursor sets and mid-flight permission changes', async () => {
  let policy = { mode: 'auto' };
  const owner = { grant: 'jobs-owner', perm: () => policy };
  const guest = { grant: 'jobs-guest', perm: () => ({ mode: 'auto' }) };
  const a = scope.run(owner, manual), b = scope.run(guest, manual);
  try {
    jobs.push(a, 'visible only under original permission');
    for (const ids of [[a.id, b.id], [a.id, 'j0123456789abcdef']]) {
      const r = await scope.run(owner, () => many(ids));
      assert.equal(r.isError, true);
      assert.match(resultText(r), /JOB_NOT_VISIBLE/);
      assert.doesNotMatch(resultText(r), /visible only/);
    }
    assert.equal((await scope.run(owner, () => many([a.id, a.id]))).isError, true);
    assert.equal((await scope.run(owner, () => many([a.id], { cursors: { [b.id]: { from: 0 } } }))).isError, true);
    const blocked = scope.run(owner, () => many([a.id], { wait: 4 }));
    assert.equal(a.watch.size, 1);
    policy = { mode: 'readonly', roots: [root] };
    const response = await blocked;
    assert.equal(response.isError, true);
    assert.doesNotMatch(resultText(response), /visible only/);
    assert.equal(a.watch.size, 0);
    assert.equal(a.status, 'running');
  } finally {
    jobs.settle(a, 'done', 0);
    jobs.settle(b, 'done', 0);
  }
});

test('wait_many cancellation releases all watchers and keeps the jobs usable', async () => {
  const a = manual(), b = manual(), controller = new AbortController(), events = [];
  try {
    const pending = call('process', { action: 'wait_many', jobs: [a.id, b.id], wait: 5 }, 'job-upgrade', undefined, {
      signal: controller.signal, _meta: { progressToken: 0 },
      sendNotification: n => events.push(n.params)
    });
    assert.equal(a.watch.size + b.watch.size, 2);
    const deadline = Date.now() + 2500;
    while (events.length < 2 && Date.now() < deadline) await delay(20);
    controller.abort();
    await pending;
    assert.equal(a.watch.size + b.watch.size, 0);
    assert.equal(a.status, 'running');
    assert.equal(b.status, 'running');
    assert.ok(events.length >= 2);
    assert.ok(events.every((e, i) => e.progressToken === 0 && (!i || e.progress > events[i - 1].progress)));
    jobs.push(a, 'available after cancelled wait');
    assert.match((await read(a.id)).structuredContent.page.output, /available after cancelled wait/);
  } finally {
    controller.abort();
    jobs.settle(a, 'done', 0);
    jobs.settle(b, 'done', 0);
  }
});

test('wait_many bounds the combined and split results across 12 jobs and supports independent cursors', async () => {
  const all = Array.from({ length: 12 }, () => manual());
  try {
    for (let i = 0; i < all.length; i++) {
      const j = all[i];
      j.tags = '';
      j.totals = { o: 0, e: 0 };
      j.streamSeen = { o: 0, e: 0 };
      jobs.push(j, String(i % 10).repeat(8000), 'stdout');
      jobs.push(j, '诊'.repeat(8000), 'stderr');
      jobs.settle(j, 'done', 0);
    }
    const ids = all.map(j => j.id).reverse();
    const r = (await many(ids, { waitMode: 'all', outputMode: 'both' })).structuredContent;
    assert.deepEqual(r.results.map(x => x.job), ids);
    assert.equal(r.completed, 12);
    const size = r.results.reduce((sum, { page, streams }) => sum + page.output.length + streams.stdout.output.length + streams.stderr.output.length, 0);
    assert.ok(size <= 90000);
    const first = r.results[0];
    assert.equal(first.page.offset, 0);
    assert.equal(first.streams.stdout.offset, 0);
    assert.equal(first.streams.stderr.offset, 0);
    const cursors = { [first.job]: { from: first.page.nextOffset, stdout: first.streams.stdout.nextOffset, stderr: first.streams.stderr.nextOffset } };
    const next = (await many([first.job], { outputMode: 'both', cursors })).structuredContent.results[0];
    assert.equal(next.page.offset, first.page.nextOffset);
    assert.equal(next.streams.stdout.offset, first.streams.stdout.nextOffset);
    assert.equal(next.streams.stderr.offset, first.streams.stderr.nextOffset);
    assert.equal(all.at(-1).seen, 0);
    assert.deepEqual(all.at(-1).streamSeen, { o: 0, e: 0 });
  } finally {
    for (const j of all) jobs.settle(j, 'done', 0);
  }
});

test('residual probe distinguishes unavailable evidence and an open output pipe', async () => {
  const missing = observeJob({}, Date.now());
  assert.equal((await boundedProbe(missing, Date.now(), () => false)).status, 'unknown');
  assert.equal((await boundedProbe(missing, Date.now(), () => true)).status, 'suspected');
  missing.dispose();
  const failed = { probe: async () => { throw new Error('fixture'); } };
  assert.equal((await boundedProbe(failed, Date.now(), () => false)).status, 'unknown');
});

test('a real descendant stays observable briefly after its parent exits', { timeout: 10000 }, async t => {
  const command = "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setTimeout(() => {}, 5000)'],{stdio:'ignore',windowsHide:true,detached:process.platform==='win32'}); child.unref(); setTimeout(() => {}, 2000);";
  const r = await start(command);
  assert.equal(r.isError, undefined, resultText(r));
  const state = r.structuredContent.descendants;
  if (WIN && state.status === 'unknown' && process.env.TOOLONE_REQUIRE_PROCESS_EVIDENCE !== '1') {
    t.diagnostic('Windows 进程快照不可用，已确认返回 unknown（' + state.reason + '）。');
    return;
  }
  assert.equal(state.status, 'detected', resultText(r));
  assert.ok(state.count >= 1);
  assert.equal(state.managed, false);
});

test('an inherited output pipe has a bounded drain and reports incomplete output', { timeout: 10000 }, async () => {
  const command = "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','process.stdout.write(\"kept\"); setTimeout(() => {}, 5000)'],{stdio:['ignore',1,2], windowsHide:true, detached:process.platform==='win32'}); child.unref(); setTimeout(() => {}, 1000);";
  const r = await start(command);
  assert.equal(r.isError, undefined, resultText(r));
  assert.match(r.structuredContent.page.output, /kept/);
  assert.equal(r.structuredContent.outputIncomplete, true, resultText(r));
  assert.ok(['detected','suspected'].includes(r.structuredContent.descendants.status), resultText(r));
});

test('available Unix shells carry state between terminal inputs and keep distinct output streams', { skip: WIN }, async () => {
  const shells = jobs.unixShells();
  assert.ok(shells.includes('sh'));
  for (const shell of shells) {
    const direct = await commands('run_command', { shell, command: "printf '%s' 'ok'; printf '%s' 'note' >&2; exit 7", wait: 5, outputMode: 'both' });
    assert.equal(direct.isError, true, resultText(direct));
    assert.equal(direct.structuredContent.exitCode, 7);
    assert.equal(direct.structuredContent.streams.stdout.output, 'ok');
    assert.equal(direct.structuredContent.streams.stderr.output, 'note');

    const opened = await commands('terminal', { action: 'open', shell });
    assert.equal(opened.isError, undefined, resultText(opened));
    const id = opened.content[0].text.match(/\bt[a-f0-9]{4}\b/)?.[0];
    assert.ok(id, resultText(opened));
    try {
      const assigned = await commands('terminal', { action: 'send', id, input: "retained='配置😀'", wait: 5 });
      assert.equal(assigned.isError, undefined, resultText(assigned));
      const shown = await commands('terminal', { action: 'send', id, input: "printf '%s' \"$retained\"", wait: 5 });
      assert.equal(shown.isError, undefined, resultText(shown));
      assert.match(resultText(shown), /配置😀/);
    } finally {
      await commands('terminal', { action: 'close', id });
    }
  }
});
