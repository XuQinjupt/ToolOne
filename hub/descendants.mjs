import { spawn, execFile } from 'node:child_process';
import path from 'node:path';

const WIN = process.platform === 'win32';
const PS = WIN ? path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '';
const result = (status, extra = {}) => ({ status, checkedAt: new Date().toISOString(), ...extra });

// Take a local process snapshot and track creation times so a reused PID
// cannot be mistaken for a previously observed descendant. Keep the helper
// warm while jobs run. A cold compiler or unavailable process is inconclusive.
const windowsScript = [
  '$ErrorActionPreference="Stop"',
  'Add-Type -TypeDefinition @\'',
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class ToolOneProcessSnapshot {',
  ' [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]',
  ' private struct Entry {',
  '  public uint size, usage, pid;',
  '  public UIntPtr heap;',
  '  public uint module, threads, parent;',
  '  public int priority;',
  '  public uint flags;',
  '  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string executable;',
  ' }',
  ' [DllImport("kernel32.dll")] private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);',
  ' [DllImport("kernel32.dll", EntryPoint="Process32FirstW")] private static extern bool First(IntPtr snap, ref Entry entry);',
  ' [DllImport("kernel32.dll", EntryPoint="Process32NextW")] private static extern bool Next(IntPtr snap, ref Entry entry);',
  ' [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr h);',
  ' [DllImport("kernel32.dll")] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);',
  ' [DllImport("kernel32.dll")] private static extern bool GetProcessTimes(IntPtr h, out long birth, out long exit, out long kernel, out long user);',
  ' public static string Read() {',
  '  IntPtr snap = CreateToolhelp32Snapshot(2, 0);',
  '  if (snap == new IntPtr(-1)) return "error";',
  '  try {',
  '   Entry entry = new Entry();',
  '   entry.size = (uint)Marshal.SizeOf(typeof(Entry));',
  '   if (!First(snap, ref entry)) return "error";',
  '   var rows = new StringBuilder();',
  '   do {',
  '    IntPtr process = OpenProcess(0x1000, false, entry.pid);',
  '    if (process == IntPtr.Zero) continue;',
  '    try {',
  '     long birth, exit, kernel, user;',
  '     if (GetProcessTimes(process, out birth, out exit, out kernel, out user) && exit == 0) {',
  '      if (rows.Length != 0) rows.Append(";");',
  '      rows.Append(entry.pid).Append(",").Append(entry.parent).Append(",").Append(birth / 10000 - 11644473600000L);',
  '     }',
  '    } finally { CloseHandle(process); }',
  '   } while (Next(snap, ref entry));',
  '   return rows.ToString();',
  '  } finally { CloseHandle(snap); }',
  ' }',
  '}',
  '\'@',
  'while ($null -ne [Console]::ReadLine()) {',
  'try { [Console]::WriteLine([ToolOneProcessSnapshot]::Read()) } catch { [Console]::WriteLine("error") }',
  '}'
].join('\n');
let monitor, request, poll, idle;
const tracked = new Set();

function closeMonitor() {
  const child = monitor;
  monitor = undefined;
  child?.stdin.end();
  child?.kill();
  completeSample();
}

function completeSample(line) {
  if (!request) return;
  const { promise, done, started, timer } = request;
  request = undefined;
  clearTimeout(timer);
  if (!line || line === 'error') return done(null);
  const rows = new Map();
  for (const item of line.trim().split(';')) {
    if (!/^\d+,\d+,\d+$/.test(item)) continue;
    const [pid, ppid, created] = item.split(',').map(Number);
    rows.set(pid, { pid, ppid, created });
  }
  for (const tracker of tracked) tracker.record(rows);
  done({ rows, started });
}

function sample() {
  if (request) return request.promise;
  try {
    if (!monitor) {
      const child = monitor = spawn(PS, ['-NoProfile', '-NonInteractive', '-Command', windowsScript],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      let incoming = '';
      child.stdin.on('error', () => { if (monitor === child) closeMonitor(); });
      child.on('error', () => { if (monitor === child) closeMonitor(); });
      child.on('exit', () => { if (monitor === child) closeMonitor(); });
      child.stdout.setEncoding('utf8').on('data', chunk => {
        if (monitor !== child) return;
        incoming += chunk;
        if (incoming.length > 500000) return closeMonitor();
        const eol = incoming.indexOf('\n');
        if (eol >= 0) {
          const line = incoming.slice(0, eol);
          incoming = incoming.slice(eol + 1);
          completeSample(line);
        }
      });
    }
    let done;
    const promise = new Promise(resolve => { done = resolve; });
    request = { done, promise, started: Date.now(), timer: setTimeout(closeMonitor, 1500) };
    monitor.stdin.write('\n');
    return promise;
  } catch {
    closeMonitor();
    return Promise.resolve(null);
  }
}

function attach(tracker) {
  clearTimeout(idle);
  tracked.add(tracker);
  if (poll) return;
  void sample();
  poll = setInterval(() => void sample(), 220);
  poll.unref();
}

function detach(tracker) {
  tracked.delete(tracker);
  if (tracked.size) return;
  clearInterval(poll);
  poll = undefined;
  idle = setTimeout(closeMonitor, 800);
  idle.unref();
}

function windowsObserver(child, spawned) {
  const known = new Map();
  let root;
  const tracker = { record(rows) {
    const parent = rows.get(child.pid);
    // Anchor the observed root only while Node still has a live child handle.
    if (!root && child.exitCode === null && child.signalCode === null && parent &&
      parent.ppid === process.pid && parent.created >= spawned - 1000) root = parent;
    if (!root) return;
    const seen = new Map();
    for (const [pid, created] of known) if (rows.get(pid)?.created === created) seen.set(pid, created);
    if (parent?.created === root.created) seen.set(root.pid, root.created);
    let previous;
    do {
      previous = seen.size;
      for (const row of rows.values()) {
        const started = seen.get(row.ppid);
        if (started !== undefined && row.created >= started) seen.set(row.pid, row.created);
      }
    } while (seen.size > previous);
    seen.delete(root.pid);
    known.clear();
    for (const pair of seen) known.set(...pair);
  } };
  attach(tracker);
  return {
    async probe(exitedAt) {
      const first = await sample();
      const snapshot = first && first.started < exitedAt ? await sample() : first;
      if (!root || !snapshot) return result('unknown', { reason: 'processSnapshotUnavailable' });
      const count = [...known].filter(([pid, created]) => snapshot.rows.get(pid)?.created === created).length;
      return count ? result('detected', { count, managed: false }) : result('noneObserved');
    },
    dispose() { detach(tracker); }
  };
}

export function observeJob(child, spawned) {
  if (!child.pid) return { probe: async () => result('unknown', { reason: 'launchFailed' }), dispose() {} };
  if (WIN) return windowsObserver(child, spawned);
  return {
    async probe() {
      try { process.kill(-child.pid, 0); }
      catch (e) { return e.code === 'ESRCH' ? result('noneObserved') : result('unknown', { reason: 'groupProbeUnavailable' }); }
      return new Promise(resolve => {
        execFile('/bin/ps', ['-e', '-o', 'pgid=,stat='], { timeout: 420, maxBuffer: 500000 }, (error, output) => {
          if (error) return resolve(result('unknown', { reason: 'groupSnapshotUnavailable' }));
          const live = output.split('\n').map(line => line.trim().split(/\s+/))
            .filter(([pgid, state]) => Number(pgid) === child.pid && state && !state.startsWith('Z'));
          resolve(live.length ? result('detected', { count: live.length, managed: false }) : result('noneObserved'));
        });
      });
    },
    dispose() {}
  };
}

export async function boundedProbe(observer, exitedAt, pipesOpen) {
  let timer;
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(result('unknown', { reason: 'probeTimeout' })), 500); });
    const evidence = await Promise.race([observer.probe(exitedAt), timeout]).catch(() => result('unknown', { reason: 'probeFailed' }));
    if (evidence.status !== 'detected' && pipesOpen()) return result('suspected', { reason: 'pipesOpen' });
    return evidence;
  } finally {
    clearTimeout(timer);
  }
}
