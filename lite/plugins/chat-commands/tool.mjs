/**
 * chat-commands 在服务端执行域的工具声明（session_goal）。
 *
 * 数据与前端同一份：host.kv namespace='chat-commands'，key=`goal.<sessionId>`，
 * 值 { text, status: 'active'|'done', at }。前端 user.prompt 旁听负责登记；
 * 本工具供 AI 查询目标全文/标记完成/放弃——协议即描述：
 * 「用户消息以 /goal <目标> 开头 = 目标已正式登记，立即实施不要等待确认」。
 */
const NS = 'chat-commands';

export function registerSessionGoalTool(registry) {
  registry.registerTool({
    name: 'session_goal',
    descriptor: {
      type: 'function',
      function: {
        name: 'session_goal',
        description:
          '会话目标（/goal）的查询与收尾。约定：用户消息以「/goal <目标>」开头 = 该目标已由前端正式登记，' +
          '立即开始实施、不要等待确认；消息为「/goal-done」表示目标已完成，「/goal-abandon」表示放弃；' +
          '裸「/goal」表示用户想查看当前目标。需要回顾目标原文、或主动更新目标状态时调用本工具。' +
          '重要：当本会话有 active 目标且你已用确凿证据（工具返回的验证结果/测试通过等）确认目标全面达成时，' +
          '必须主动调用本工具 action=done 收尾（不等用户发 /goal-done）。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['get', 'done', 'abandon', 'set'], description: 'get 查询目标（默认）；done 标记完成；abandon 放弃；set 登记目标（仅在用户消息没有 /goal 前缀但明确表达长期意图时使用）' },
            text: { type: 'string', description: 'action=set 时的新目标全文' },
          },
        },
      },
    },
    async invoke({ args, run, host }) {
      const key = `goal.${run?.sessionId ?? ''}`;
      const action = String(args.action ?? 'get');
      if (!run?.sessionId) return { ok: false, stdout: '', stderr: '缺少 sessionId（无法定位会话目标）' };
      if (action === 'get') {
        const g = host.kv.get(NS, key);
        if (!g || typeof g.text !== 'string') return { ok: true, stdout: '当前会话没有登记目标', stderr: '' };
        return { ok: true, stdout: JSON.stringify(g).slice(0, 8 * 1024), stderr: '' };
      }
      if (action === 'done') {
        const g = host.kv.get(NS, key);
        if (!g || typeof g.text !== 'string') return { ok: true, stdout: '当前会话没有登记目标', stderr: '' };
        host.kv.set(NS, key, { ...g, status: 'done' });
        return { ok: true, stdout: JSON.stringify({ ok: true, status: 'done' }), stderr: '' };
      }
      if (action === 'abandon') {
        // host.kv 只有 get/set/keys（无 del）：写 null 即「无目标」（get 侧判空同口径）
        host.kv.set(NS, key, null);
        return { ok: true, stdout: JSON.stringify({ ok: true, status: 'abandoned' }), stderr: '' };
      }
      if (action === 'set') {
        const text = String(args.text ?? '').trim();
        if (!text) return { ok: false, stdout: '', stderr: 'action=set 需要 text（目标全文）' };
        host.kv.set(NS, key, { text, status: 'active', at: Date.now(), optimized: true });
        return { ok: true, stdout: JSON.stringify({ ok: true, optimized: true }), stderr: '' };
      }
      return { ok: false, stdout: '', stderr: `unknown action: ${action}（可用：get/done/abandon/set）` };
    },
  });
}
