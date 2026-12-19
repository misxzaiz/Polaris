/**
 * phone-agent 在服务端执行域的工具声明（phone）。
 * 下发仍走本插件自己的 /api/phone/command（等手机 SSE 结果）。
 */
const FEEDBACK_CAP = 8 * 1024;

export function registerPhoneTool(registry) {
  registry.registerTool({
    name: 'phone',
    descriptor: {
      type: 'function',
      function: {
        name: 'phone',
        description:
          '访问用户的手机端点：读/写手机剪贴板、发手机通知、抓取手机当前页面文本。手机必须在线（App 处于打开状态）且用户已在手机上确认允许访问；离线或未确认会返回明确错误，请把错误转述给用户而不是重试。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              description: '能力动作：clipboard.read / clipboard.write（参数 text）/ notify（title/body）/ page.snap / location / device.info / battery / network / screen.state / vibrate（ms）/ toast（text）/ open.url（url）/ share（text/title/url）/ alarm.set（hour/minute/label）/ timer.set（seconds/label）/ intent.send（action_/dataUri/extras）/ diagnose',
            },
            text: { type: 'string', description: '文本；alarm.set 等结构化动作可传 JSON 对象字符串（如 {"hour":15,"minute":2}），会解析合并' },
            title: { type: 'string' }, body: { type: 'string' },
            url: { type: 'string' }, ms: { type: 'number' },
            hour: { type: 'number' }, minute: { type: 'number' },
            seconds: { type: 'number' }, label: { type: 'string' },
            action_: { type: 'string' }, dataUri: { type: 'string' }, extras: { type: 'object' },
            timeoutMs: { type: 'number' },
          },
          required: ['action'],
        },
      },
    },
    async invoke({ args, signal, host }) {
      const KEYS = ['text', 'title', 'body', 'url', 'ms', 'hour', 'minute', 'seconds', 'label', 'action_', 'dataUri', 'extras', 'actions'];
      const payload = {};
      for (const k of KEYS) if (args[k] !== undefined) payload[k] = args[k];
      // 约定：text 是合法 JSON 对象时，白名单键合并进 payload（结构化参数经 text 兜底透传）
      if (typeof args.text === 'string' && args.text.trimStart().startsWith('{')) {
        try {
          const j = JSON.parse(args.text);
          if (j && typeof j === 'object') for (const k of KEYS) if (j[k] !== undefined) payload[k] = j[k];
        } catch { /* 非 JSON 文本照旧按纯文本透传 */ }
      }
      const r = await host.callEndpoint('/api/phone/command', {
        action: String(args.action ?? ''),
        payload,
        timeoutMs: args.timeoutMs ? Number(args.timeoutMs) : undefined,
      }, signal);
      const j = r.json ?? {};
      const ok = r.ok && j.ok !== false;
      return { ok, stdout: ok ? JSON.stringify(j.result ?? j).slice(0, FEEDBACK_CAP) : '', stderr: ok ? '' : String(j.error ?? `HTTP ${r.status}`) };
    },
  });
}
