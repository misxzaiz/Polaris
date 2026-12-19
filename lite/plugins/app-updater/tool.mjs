/**
 * app-updater 插件的 AI 工具声明（open_panel）：把面板内嵌进 AI 对话。
 *
 * 动机（2026-11-29 用户需求）：AI 对话中直接展示可操作的面板（如版本面板），
 * 而不是让用户自己去右侧面板区找。实现走现成的 artifact 通道：
 * 工具 emit `artifact.created`（rendererType=viewType）→ chat-lite 的 ArtifactSlot
 * 按 CHANNEL_ARTIFACT_RENDERERS 注册表取组件 → 面板本体渲染在消息流里。
 *
 * 面板组件是否可内嵌由**前端**决定：插件在 setup 时把面板组件注册进
 * CHANNEL_ARTIFACT_RENDERERS（见 index.tsx）。本工具只负责 emit 事件，
 * 若目标面板没注册内嵌渲染器，ArtifactSlot 会渲染兜底提示（不崩不空白）。
 * 因此 SUPPORTED 里只放已确认注册了内嵌渲染器的面板。
 */
// 面板清单读取注入：tool.mjs 被 server.mjs（Node 半边）import，node:fs 等内置模块
// 由调用侧解析（arch 门禁：插件 bundle 文件不得裸引 node:* —— tool.mjs 属 UI 半边清单）。
// server.mjs 装配时传入 readPanelIndex 实现；缺省回退仅版本面板（旧产物未重建时工具不至于全废）。
let panelIndexReader = () => ({ 'app-updater.version': '版本面板' });

export function setPanelIndexReader(fn) {
  if (typeof fn === 'function') panelIndexReader = fn;
}

/** 面板清单的 AI 可读描述（截断防爆 prompt） */
function describePanels() {
  // 格式「id=标题」用等号连接：比括号省 1/3 字符，避免 32 个面板全量拼按时超长被截断
  // （截断会让 AI 看到不完整清单、误判面板不存在）。
  const list = Object.entries(panelIndexReader())
    .map(([id, title]) => `${id}=${title}`)
    .join(' ');
  return list.length > 1500 ? `${list.slice(0, 1500)}…` : list;
}

export function registerOpenPanelTool(registry) {
  registry.registerTool({
    name: 'open_panel',
    descriptor: {
      type: 'function',
      function: {
        name: 'open_panel',
        description:
          '把一个操作面板直接内嵌到 AI 对话中展示，用户可在对话里直接查看和操作（无需跳转右侧面板区）。' +
          '适合「需要用户看/操作某个面板」的场景，如查版本、看用量台账、看部署状态。面板卡片与右侧面板是同一组件同一数据源。',
        parameters: {
          type: 'object',
          properties: {
            panelId: {
              type: 'string',
              description: `面板 id（形如 <插件名>.<组件名>）。可用面板：${describePanels()}`,
            },
          },
          required: ['panelId'],
        },
      },
    },
    // 只 emit 一个渲染事件，无破坏面：免审批
    noApproval: true,
    async invoke({ args, run, call, host }) {
      const panelId = String(args.panelId ?? '').trim();
      // 面板清单来源：构建期生成的 public/plugins/panels.json（全部启用的 panel 槽贡献）。
      // 白名单曾硬编码单一面板——2026-11-29 通用化：任何插件注册的右侧面板都可内嵌。
      const SUPPORTED = panelIndexReader();
      if (!SUPPORTED[panelId]) {
        return {
          ok: false,
          stdout: '',
          stderr: `[open_panel] 不支持的面板：${panelId || '(空)'}（可用：${Object.keys(SUPPORTED).join(' / ')}）`,
        };
      }
      host.emit(run, 'artifact.created', {
        sessionId: run.sessionId,
        messageId: run.assistantId,
        callId: call.id,
        rendererType: panelId,
        title: SUPPORTED[panelId],
        data: { viewType: panelId },
      });
      return {
        ok: true,
        stdout: `[面板已内嵌] ${SUPPORTED[panelId]} 已渲染在对话中，用户可直接操作。`,
        stderr: '',
      };
    },
  });
}
