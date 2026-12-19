import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const MAX_JOBS = 24;
const MAX_ACTIVE_JOBS = 8;
const MAX_BUF_CHARS = 256 * 1024;

export function createJobManager({ shellCommand, killTree, decodeBuf, win = process.platform === 'win32' }) {
  const jobs = new Map();

  function pruneOld() {
    if (jobs.size <= MAX_JOBS) return;
    const finished = [...jobs.values()]
      .filter((j) => j.status !== 'running')
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    while (jobs.size > MAX_JOBS && finished.length) {
      const oldest = finished.shift();
      jobs.delete(oldest.id);
    }
  }

  function appendOutput(job, chunk) {
    const text = decodeBuf(chunk);
    if (!text) return;
    job.buffer += text;
    job.totalChars += text.length;
    if (job.buffer.length > MAX_BUF_CHARS) {
      const drop = job.buffer.length - MAX_BUF_CHARS;
      job.buffer = job.buffer.slice(drop);
      job.baseOffset += drop;
    }
    notifyWaiters(job);
  }

  function notifyWaiters(job) {
    if (!job.waiters.size) return;
    for (const fn of [...job.waiters]) fn();
  }

  function start({ cmd, cwd, shell }) {
    const active = [...jobs.values()].filter((j) => j.status === 'running').length;
    if (active >= MAX_ACTIVE_JOBS) {
      throw Object.assign(new Error(`后台任务过多（同时最多 ${MAX_ACTIVE_JOBS} 个）`), { status: 429, code: 'busy' });
    }
    const spec = shellCommand(shell, cmd);
    const id = `job_${randomBytes(4).toString('hex')}`;
    const child = spawn(spec.file, spec.args, {
      cwd,
      env: process.env,
      windowsHide: true,
      windowsVerbatimArguments: !!spec.verbatim,
      detached: !win,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const job = {
      id,
      cmd,
      cwd: cwd || process.cwd(),
      shell,
      pid: child.pid ?? null,
      status: 'running',
      exitCode: null,
      startedAt: Date.now(),
      endedAt: null,
      buffer: '',
      baseOffset: 0,
      totalChars: 0,
      child,
      waiters: new Set(),
    };
    jobs.set(id, job);
    pruneOld();

    child.stdout.on('data', (c) => appendOutput(job, c));
    child.stderr.on('data', (c) => appendOutput(job, c));
    child.on('error', (e) => {
      job.status = 'error';
      job.endedAt = Date.now();
      appendOutput(job, Buffer.from(`\n[启动失败] ${e.message}\n`, 'utf8'));
    });
    child.on('close', (code) => {
      if (job.status === 'running') job.status = code === 0 ? 'done' : 'failed';
      job.exitCode = code;
      job.endedAt = Date.now();
      notifyWaiters(job);
    });
    return {
      jobId: job.id,
      pid: job.pid,
      cmd: job.cmd,
      cwd: job.cwd,
      status: job.status,
      startedAt: job.startedAt,
    };
  }

  function list() {
    return [...jobs.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((j) => ({
        jobId: j.id,
        pid: j.pid,
        cmd: j.cmd.length > 120 ? `${j.cmd.slice(0, 120)}…` : j.cmd,
        cwd: j.cwd,
        status: j.status,
        exitCode: j.exitCode,
        startedAt: j.startedAt,
        endedAt: j.endedAt,
        durationMs: (j.endedAt ?? Date.now()) - j.startedAt,
        totalChars: j.totalChars,
      }));
  }

  function readOutput(jobId, { sinceOffset = 0, maxChars = 16_000 } = {}) {
    const job = jobs.get(jobId);
    if (!job) return null;
    const reqOff = Math.max(0, Number(sinceOffset) || 0);
    const dropped = reqOff < job.baseOffset ? job.baseOffset - reqOff : 0;
    const relStart = Math.max(0, reqOff - job.baseOffset);
    let chunk = job.buffer.slice(relStart);
    let truncated = false;
    const cap = Math.min(64_000, Math.max(512, Number(maxChars) || 16_000));
    if (chunk.length > cap) {
      chunk = chunk.slice(chunk.length - cap);
      truncated = true;
    }
    return {
      jobId: job.id,
      pid: job.pid,
      cmd: job.cmd,
      status: job.status,
      exitCode: job.exitCode,
      durationMs: (job.endedAt ?? Date.now()) - job.startedAt,
      output: chunk,
      dropped,
      truncated,
      nextOffset: job.baseOffset + job.buffer.length,
    };
  }

  async function wait(jobId, { sinceOffset = 0, timeoutMs = 15_000, maxChars = 16_000 } = {}) {
    const job = jobs.get(jobId);
    if (!job) return null;
    const ms = Math.min(30_000, Math.max(200, Number(timeoutMs) || 15_000));
    const want = Math.max(0, Number(sinceOffset) || 0);
    const hasUpdate = () => job.status !== 'running' || job.baseOffset + job.buffer.length > want;
    if (!hasUpdate()) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          job.waiters.delete(onWake);
          resolve();
        }, ms);
        const onWake = () => {
          if (hasUpdate()) {
            clearTimeout(timer);
            job.waiters.delete(onWake);
            resolve();
          }
        };
        job.waiters.add(onWake);
      });
    }
    return readOutput(jobId, { sinceOffset: want, maxChars });
  }

  function stop(jobId) {
    const job = jobs.get(jobId);
    if (!job) return null;
    if (job.status === 'running') {
      job.status = 'stopped';
      job.endedAt = Date.now();
      killTree(job.child);
      notifyWaiters(job);
    }
    return {
      jobId: job.id,
      status: job.status,
      exitCode: job.exitCode,
      durationMs: (job.endedAt ?? Date.now()) - job.startedAt,
    };
  }

  function stopAll() {
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        job.status = 'stopped';
        job.endedAt = Date.now();
        killTree(job.child);
      }
    }
  }

  return { start, list, readOutput, wait, stop, stopAll };
}
