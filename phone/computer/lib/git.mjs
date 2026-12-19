import { spawn } from 'node:child_process';

function runGitCmd(args, cwd, timeoutMs = 15_000, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C.UTF-8' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    let outLen = 0;
    let truncated = false;
    child.stdout.on('data', (c) => {
      const free = maxBytes - outLen;
      if (free <= 0) {
        truncated = true;
        return;
      }
      const keep = c.length > free ? c.subarray(0, free) : c;
      if (keep.length < c.length) truncated = true;
      out.push(keep);
      outLen += keep.length;
    });
    child.stderr.on('data', (c) => {
      if (err.length < 16) err.push(c);
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error('git 命令执行超时'));
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`无法运行 git：${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8').trim();
      if (code !== 0) {
        return reject(new Error(stderr || `git 退出码 ${code}`));
      }
      resolve({ stdout, stderr, truncated });
    });
  });
}

export async function runGitRead({ action, cwd, filePath, limit = 15, staged = false }) {
  const act = String(action || 'status').trim();
  if (act === 'status') {
    const r = await runGitCmd(['status', '--porcelain=v1', '-b'], cwd);
    return { action: 'status', output: r.stdout.trim() || '工作树干净', truncated: r.truncated };
  }
  if (act === 'diff') {
    const args = ['diff'];
    if (staged) args.push('--cached');
    if (filePath) args.push('--', String(filePath));
    const r = await runGitCmd(args, cwd);
    return { action: 'diff', output: r.stdout.trim() || '（无差异）', truncated: r.truncated };
  }
  if (act === 'log') {
    const n = Math.min(50, Math.max(1, Number(limit) || 15));
    const args = ['log', `-n`, String(n), '--date=short', '--pretty=format:%h %ad %an | %s'];
    if (filePath) args.push('--', String(filePath));
    const r = await runGitCmd(args, cwd);
    return { action: 'log', output: r.stdout.trim() || '（无提交记录）', truncated: r.truncated };
  }
  if (act === 'branches') {
    const r = await runGitCmd(['branch', '-a', '--format=%(HEAD) %(refname:short)  %(objectname:short) %(subject)'], cwd);
    return { action: 'branches', output: r.stdout.trim() || '（无分支）', truncated: r.truncated };
  }
  throw new Error('action 必须是 status、diff、log 或 branches');
}
