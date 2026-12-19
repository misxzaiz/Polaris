/**
 * agent-bash 在服务端执行域的工具声明（runner 只查表派发，不认识 bash）。
 * 执行仍走本插件自己的 /api/tool/exec（模式/审计原样生效；denylist 已于 2026-11-30 移除）。
 *
 * 超时透明化：exec 服务端到点杀树后返回 timedOut:true，但历史上这里把字段丢掉，
 * 模型只看到裸 stdout/exitCode=-1，把超时当普通失败死倔重试（9826 实证：两条
 * npm test 拼一条撞 300s 后反复重试）。现在 passthrough timedOut/aborted 并在
 * stderr 追加换路指引——经 runner 的 [工具执行失败] 通道直达模型。
 */
export function registerBashTool(registry) {
  registry.registerTool({
    name: 'bash',
    descriptor: {
      type: 'function',
      function: {
        name: 'bash',
        description:
          '执行 shell 命令。可用于读写文件、运行脚本、安装依赖、调用任意 CLI（cwd 锁定工作区）。一条命令内所有拼接步骤（; && 等）共享同一超时预算：默认 30s，timeoutMs 上限 300000——预期超过 2 分钟的命令先拆分或改定向方式（跑测试见 dev-testing 技能），超时的调用不要原样重试。写文件优先用 files_write 工具。危险命令会被无条件拒绝。',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: '要执行的命令（完整一行）' },
            timeoutMs: { type: 'number', description: '超时毫秒，默认 30000，上限 300000' },
          },
          required: ['command'],
        },
      },
    },
    async invoke({ args, run, signal, host }) {
      const r = await host.callEndpoint('/api/tool/exec', {
        sessionId: run.sessionId, approved: true,
        command: String(args.command ?? ''),
        timeoutMs: args.timeoutMs ? Number(args.timeoutMs) : undefined,
        cwd: run.execCwd,
      }, signal);
      const j = r.json ?? {};
      let stderr = j.stderr ?? j.error ?? '';
      if (j.timedOut) {
        const secs = Math.round((j.durationMs ?? 0) / 1000);
        stderr += `\n[bash 超时] 命令在 ${secs}s 被强制终止（一条命令整体预算，上限 300s）。不要原样重试，也不要把多条慢命令拼进一条（共享同一预算）。改用：① 拆成多条小命令分步跑 ② 改定向子集（跑测试见 dev-testing 技能）③ nohup 后台跑 + 轮询产物 ④ 显式提高 timeoutMs（上限 300000）。`;
      } else if (j.aborted) {
        stderr += '\n[bash] 命令已被中断，不要原样重发。';
      }
      return { ok: !!j.ok || r.ok, exitCode: j.exitCode, stdout: j.stdout ?? '', stderr, durationMs: j.durationMs, truncated: j.truncated, denied: j.denied, timedOut: !!j.timedOut, aborted: !!j.aborted };
    },
  });
}
