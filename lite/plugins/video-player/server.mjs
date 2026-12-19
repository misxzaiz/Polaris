/**
 * video-player 服务端半边：
 * - video_play 一个 AI 工具（registry 注入即注册，免审批只读）：
 *   任意视频链接/裸号 → 识别 → 探测（直链）→ 发产物卡（rendererType=video-player）；
 * - GET /api/video/resolve?url= 面板数据端点（会话门禁，同 bilibili-player 纪律）：
 *   识别 + 探测 + 返回播放策略，面板据此直接挂播放器。
 *
 * 零媒体转发：本插件不代理任何媒体字节。native/hls 直链由浏览器直接拉流；
 * B站一律走 player.bilibili.com 官方 iframe。
 */
import { normalizeVideoInput, buildPlayback, probeVideoUrl, resolveShortLink } from './lib/core.mjs';

/** 解析任意输入（含 b23.tv 短链跟随）→ 结构化描述；失败 null */
async function resolveTarget(input) {
  let parsed = normalizeVideoInput(input);
  if (parsed?.type === 'bilibili-short') {
    const finalUrl = await resolveShortLink(parsed.url);
    if (!finalUrl) return null;
    parsed = normalizeVideoInput(finalUrl);
  }
  return parsed;
}

/** 完整解析链：识别 → 策略 →（直链时）探测。返回 { input, playback, probe? } */
async function resolveWithProbe(input) {
  const parsed = await resolveTarget(input);
  if (!parsed) return { input: null, playback: { mode: 'error', reason: 'unparseable' } };
  const playback = buildPlayback(parsed);
  // 直链才需要探测可用性（iframe/native-B站不由我们探）
  if (playback.mode === 'native' || playback.mode === 'hls') {
    const probe = await probeVideoUrl(playback.url);
    return { input: parsed, playback, probe };
  }
  return { input: parsed, playback };
}

export function createServerPart(options = {}) {
  const getSession = options.getSession;

  // ── AI 工具注册 ────────────────────────────────────────────────
  if (options.registry) {
    options.registry.registerTool({
      name: 'video_play',
      descriptor: {
        type: 'function',
        function: {
          name: 'video_play',
          description:
            '在对话里嵌入播放一个视频：支持 mp4/webm/mov/mkv 直链、m3u8(HLS) 直链、' +
            'B站视频（www/m.bilibili.com 链接、b23.tv 短链、bilibili:// 协议、裸 BV/av 号）。' +
            '直链会先探测可用性（404 等会明确报错）；B站走官方嵌入播放器（清晰度受未登录限制）。' +
            'page 为B站分P号（默认1）。发完会话里出现可播放的视频卡。',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', description: '视频直链、B站链接/短链/协议链接/裸BV或av号' },
              title: { type: 'string', description: '卡片标题（可省略，默认取文件名或视频号）' },
            },
            required: ['url'],
          },
        },
      },
      noApproval: true,
      async invoke({ args, run, call, host }) {
        const raw = String(args.url ?? '').trim();
        if (!raw) return { ok: false, stdout: '', stderr: '[播放失败] 缺少 url 参数' };

        const { input, playback, probe } = await resolveWithProbe(raw);

        // 直链探测失败：明确报错（防「发了个死链卡」）
        if (probe && !probe.ok) {
          return { ok: false, stdout: '', stderr: `[播放失败] 直链不可用：${probe.reason ?? '未知错误'}（${playback.url}）` };
        }
        // 识别不了的输入：明确报错，不猜
        if (playback.mode === 'error') {
          return { ok: false, stdout: '', stderr: `[播放失败] 无法识别或不支持的视频地址：${raw}（支持 mp4/webm/mov/mkv/m3u8 直链与B站视频）` };
        }

        const displayTitle = String(args.title ?? '').trim()
          || (input.type === 'bilibili' ? `B站视频 ${input.bvid ?? 'av' + input.avid}` : decodeURIComponent((playback.url.split('/').pop() ?? '').split('?')[0]) || '视频');

        host.emit(run, 'artifact.created', {
          sessionId: run.sessionId,
          messageId: run.assistantId,
          callId: call.id,
          rendererType: 'video-player',
          title: displayTitle,
          data: {
            title: displayTitle,
            input,
            playback,
            probed: Boolean(probe),
          },
        });

        const modeNote = playback.mode === 'iframe'
          ? 'B站官方嵌入播放器'
          : playback.mode === 'hls' ? 'HLS(m3u8) 流' : '直链';
        return {
          ok: true,
          stdout: `[视频已发送] ${displayTitle}（${modeNote}）。对话中已出现播放卡，可点击播放。`,
          stderr: '',
        };
      },
    });
  }

  // ── HTTP 端点：面板解析/探测 ────────────────────────────────────
  return async function videoPlayerApi(req, res, next) {
    const [pathname, query = ''] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/video/')) return next?.();

    const session = getSession?.(req);
    if (!session) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized', code: 'SESSION_REQUIRED' }));
    }

    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (pathname === '/api/video/resolve' && req.method === 'GET') {
      const params = new URLSearchParams(query);
      const url = String(params.get('url') ?? '').trim();
      if (!url) {
        return sendJson(400, { ok: false, error: '缺少 url 参数', code: 'URL_REQUIRED' });
      }
      const { input, playback, probe } = await resolveWithProbe(url);
      if (!input) {
        return sendJson(400, { ok: false, error: `无法解析的视频地址：${url}`, code: 'UNPARSEABLE' });
      }
      if (probe && !probe.ok) {
        return sendJson(404, { ok: false, error: `直链不可用：${probe.reason ?? '未知错误'}`, code: 'UNREACHABLE', playback });
      }
      if (playback.mode === 'error') {
        return sendJson(400, { ok: false, error: '不支持的视频地址（仅支持直链与B站视频）', code: 'UNSUPPORTED', input });
      }
      return sendJson(200, { ok: true, input, playback });
    }

    return sendJson(404, { error: 'not found', code: 'NOT_FOUND' });
  };
}
