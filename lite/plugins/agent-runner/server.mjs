/**
 * agent-runner 插件的服务端半边（/api/agent/*）：AI 编排循环的服务端执行器。
 *
 * spec：docs/chat-server-orchestration-plan.md（B1 服务端编排）+ docs/agent-runner-plan.md
 *
 * 解决的两个根因（原前端 agent-loop 的结构性缺陷）：
 * ① 流式中刷新页面任务即死——shadow transcript / 循环 / 审批挂起全在浏览器闭包；
 * ② 多设备看不到执行中的实时情况——执行状态只在发起设备内存。
 *
 * 架构：
 * - 编排循环跑在本服务端中间件进程内（异步任务，不 spawn 子进程）；
 * - runs 表（内存）：runId → { sessionId, shadow, phase, cursor, abort, subs… }；
 * - 事件先落盘（<dataDir>/agent-runs/<runId>.events.jsonl）再扇出（SSE）；
 *   订阅端带 Last-Event-Id 续传——刷新/重连后 UI 从事件日志完整重建；
 * - 模型调用直连 provider store + undici（与 relay-core 同款超时/断流语义），
 *   key 只在服务端；工具调用直连各工具 server 半边端点（loopback，沿用其
 *   cookie 门禁之下的同一裁决/审计；会话身份用系统级 Bearer 临时凭证）；
 * - 审批服务端挂起（Promise），任意在线设备 POST /approve 先到先得；
 *   全部设备离线 120s 超时自动拒绝（沿用前端 agent-loop 语义）。
 *
 * 安全模型：
 * - 会话 cookie 硬门禁（未登录 401）；PLITE_AGENT_RUNNER=0 一键禁用；
 * - runId/sessionId 匹配 ^[A-Za-z0-9_-]{1,64}$（防路径穿越）；
 * - 工具执行沿用 agent-bash 的 mode/审计裁决（denylist 已移除 2026-11-30；approved 标记由本编排器
 *   在审批通过后携带，服务端二次校验语义不变）；
 * - 事件日志按 run 落盘，run 结束保留（UI 重放需要），由 GC 按 TTL 清理。
 */
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync, renameSync, readdirSync, rmSync, statSync, openSync, writeSync, closeSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
// 工具 loopback 调用专用 dispatcher：undici 默认 headers/body 300s 超时会把
// 「排队中的长命令」（agent-bash 上限 300s + 8s 杀树宽限）砍成神秘 fetch failed，
// 模型拿不到真实原因就死倔重试（real-engine 对上游同款问题的正解模式）。
import { Agent, fetch as undiciFetch } from 'undici';
const TOOL_CALL_TIMEOUT_MS = 30 * 60 * 1000;
const toolCallAgent = new Agent({ headersTimeout: TOOL_CALL_TIMEOUT_MS, bodyTimeout: TOOL_CALL_TIMEOUT_MS });
// 上下文压缩（simple_ai/compact.rs 语义纯函数；Node 24 类型剥离直接吃 TS）。
// 零 DOM/零副作用：UsageAccumulator/estimateTokens/compactShadow 均可服务端复用。
import { UsageAccumulator, estimateTokens, compactShadow } from '../shared/context-compact.ts';
import { buildUsagePayload } from '../shared/usage.ts';
import { summarizeToolCall } from '../shared/tool-summary.ts';
// 编排协议工具：仅 `interactive`（向用户提问的编排原语，依赖 run 的挂起回填表）。
// 所有**领域工具**（bash/files/files_write/render/browser/read_skill/ledger/translate/
// suggestions/transcript/phone/market_*/mcp_*）由各自插件的 server 半边在
// createServerPart 里经 registry.registerTool 自注册——runner 不认识任何具体工具。
import { registerOrchestrationTools } from './orchestration-tools.mjs';
import { reduceEventsToBlocks } from './reduce-blocks.mjs';

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RUNS_DIR = 'agent-runs';

/** 智能起名（2026-12-08）：首轮 run 收敛后由服务端异步生成会话标题。
 *  提示词要求 4-12 字、无标点引号；生成失败/超时静默跳过（兜底仍有截断名）。
 *  2026-12-08 晚改版：**默认关闭**——AI 经 auto_title_config 工具显式开启后才工作；
 *  可指定专用模型（providerId+modelId，走 real-engine resolveModel），未指定跟随当前会话模型。 */
const AUTO_TITLE_TIMEOUT_MS = 12_000;
/** 智能起名配置（kv: agent-runner/auto-title）。缺省=关闭，AI 不主动配置就不开启。 */
export const AUTO_TITLE_DEFAULTS = { enabled: false, providerId: '', modelId: '' };

/** 配置归一化：非法/缺省回落默认；modelId/providerId 只收安全字符串。 */
export function normalizeAutoTitle(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const str = (v) => (typeof v === 'string' ? v.trim().slice(0, 120) : '');
  return {
    enabled: r.enabled === true,
    providerId: str(r.providerId),
    modelId: str(r.modelId),
  };
}

/** 从模型输出提取干净标题：压空白、去首尾引号与句读、截 12 字、空则 null。 */
export function extractTitle(text) {
  let t = String(text ?? '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^["'「」『』《》]+|["'「」『』《》]+$/g, '');
  t = t.replace(/[。．.，,！!？?；;：:]+$/g, '').trim();
  if (!t) return null;
  return t.slice(0, 12);
}
/** SSE 保活 ping 间隔 */
const SSE_PING_MS = 15_000;
/**
 * 审批挂起超时（无人值守自动拒绝）。2026-12-07 放宽 120s → 10min：
 * 全设备离线时用户可能手机锁屏/网络切换，窗口要对齐「回来还能批」的体验
 * （与前端 liveTurn 工具阶段看门狗 TOOL_PHASE_TIMEOUT_MS 同为 10min，单轮
 * 审批不会先于看门狗误判）。askApproval/askInteractive 共用；interactive
 * 超时 resolve __timeout 同样受益。approve 先到先得语义不变。
 * env 注入仅用于测试/演练（PLITE_APPROVAL_TIMEOUT_MS）。
 */
const APPROVAL_TIMEOUT_MS = Number(process.env.PLITE_APPROVAL_TIMEOUT_MS ?? 600_000);
/**
 * 循环护栏默认值（对齐前端 agent-loop 2026-11-25 恢复的循环闸）。
 * 2026-11-28 配置化：实际生效值经 kv（namespace=agent-runner，key=guardrail）持久化，
 * 会话设置面板可改（GET/POST /api/agent/guardrail）；run 发起时快照到 run.guardrail，
 * 进行中的 run 不受中途改配置影响。关闭开关 = 不设上限（跑到模型收敛或用户中断）。
 */
const GUARDRAIL_DEFAULTS = { enabled: true, maxTurns: 40, maxToolCalls: 80, repeatWindowMs: 5000 };

/** 循环护栏配置归一化：非法/缺省字段回落默认，数值取整并夹紧（1..上限）防手滑写 0/负数卡死循环。 */
function normalizeGuardrail(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const clampInt = (v, lo, hi, dflt) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n >= lo ? Math.min(hi, n) : dflt;
  };
  // repeatWindowMs：重复调用护栏的时间窗（毫秒）。0 = 关闭时间窗（回落旧行为：
  // 逐字重复即判重复，无时间豁免）；>0 = 距上次派发超过该时长才放行执行（合法监测
  // 如 sleep→read 轮询不再被误拦）。上限 300s 防 AI 误设超大值。
  const repeatWindowMs = clampInt(r.repeatWindowMs ?? GUARDRAIL_DEFAULTS.repeatWindowMs, 0, 300000, GUARDRAIL_DEFAULTS.repeatWindowMs);
  return {
    enabled: r.enabled !== false,
    maxTurns: clampInt(r.maxTurns ?? GUARDRAIL_DEFAULTS.maxTurns, 1, 1000, GUARDRAIL_DEFAULTS.maxTurns),
    maxToolCalls: clampInt(r.maxToolCalls ?? GUARDRAIL_DEFAULTS.maxToolCalls, 1, 10000, GUARDRAIL_DEFAULTS.maxToolCalls),
    repeatWindowMs,
  };
}
/** 截断结果喂回模型的上下限（对齐 FEEDBACK_CAP） */
const FEEDBACK_CAP = 8 * 1024;
/** 单 run 事件日志大小上限（防失控；超出截断并标记） */
const RUN_LOG_MAX_BYTES = 32 * 1024 * 1024;
/** 已结束 run 的事件日志保留期（GC 懒清理） */
const RUN_LOG_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 并发 run 上限（单 owner 场景） */
const MAX_CONCURRENT_RUNS = 3;
/** SSE delta 合批窗口（毫秒）：逐 token 不逐条 write/落盘，降事件循环压力 */
const DELTA_FLUSH_MS = 16;
/** sessionShadows 上限（LRU）：跨 run 只保留最近 N 个会话的 shadow，防常驻泄漏 */
const MAX_SESSION_SHADOWS = 24;
/** 单个 run buffer 上限（超出丢弃最旧——syncTurnToSession 只需未同步段） */
const MAX_RUN_BUFFER = 4096;
/**
 * 单个工具调用参数体积上限（原始 arguments JSON 字符数）。
 * 2026-11-27 9826 事故：模型把图片 base64（64KB+）塞进工具参数，以 ~135B/s 流了
 * 8 分钟（10k+ args.delta 事件、1.7MB 日志），期间零正文零新卡——用户视为「对话中断」
 * 按停；同时烧掉上万输出 token，随时撞 max_tokens。大内容一律走文件+路径。
 */
const MAX_TOOL_ARGS_CHARS = 32 * 1024;

export function createServerPart(options = {}) {
  const getSession = options.getSession;
  const dataDir = resolve(options.dataDir ?? '.polaris-lite');
  const runsDir = resolve(dataDir, RUNS_DIR);
  const auditFile = resolve(dataDir, 'agent-runner-audit.log');
  const hardOff = process.env.PLITE_AGENT_RUNNER === '0';

  // ---- 系统级临时凭证（工具 server 半边的 Bearer 门禁；仅 loopback） ----
  // tempTokens 是「token → {expiresAt, owner}」Map（auth-session 注入），verifyTempToken
  // 校验 owner=注册人用户名。编排器在首次需要时自签一个 owner=注册人的系统 token
  //（TTL 24h，续期懒触发）——工具 server 半边的 mode/审计裁决原样生效，
  // Bearer 只表达「本地系统调用已审批」这一既有语义（与 auth-session 文档一致）。
  const verifyTempToken = options.verifyTempToken;
  const tempTokens = options.tempTokens;
  let systemToken = null;
  function ensureSystemToken() {
    try {
      if (systemToken && verifyTempToken?.(systemToken)) return systemToken;
      const ownerName = (() => {
        try {
          const ownerFile = resolve(dataDir, 'auth-owner.json');
          if (existsSync(ownerFile)) return String(JSON.parse(readFileSync(ownerFile, 'utf8')).username ?? 'root');
        } catch { /* 读不到按 root */ }
        return 'root';
      })();
      const token = randomBytes(24).toString('hex');
      const ttlMs = 24 * 60 * 60 * 1000;
      tempTokens?.set?.(token, { expiresAt: Date.now() + ttlMs, owner: ownerName });
      systemToken = token;
      return systemToken;
    } catch { /* 取不到就退化：工具调用不带 Bearer（confirm 模式走 approved 标记） */ }
    return null;
  }

  function audit(entry) {
    try {
      mkdirSync(dataDir, { recursive: true });
      appendFileSync(auditFile, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
    } catch { /* 审计失败不阻断业务 */ }
  }

  // ------------------------------------------------------------------
  // runs 表（内存；进程重启即全收口——宿主重启=所有 loop 已死，与旧语义一致）
  // ------------------------------------------------------------------
  /** runId → run 记录 */
  const runs = new Map();
  /** sessionId → runId（同会话单飞；重复 start 返回既有 run） */
  const runsBySession = new Map();
  /** sessionId → 上一 run 的 shadow（多轮会话跨 run 延续；进程内存态） */
  const sessionShadows = new Map();
  /** `sessionId::assistantId` → 已结束 run 的可续写快照（「继续」按钮服务端恢复；LRU 上限） */
  const resumableRuns = new Map();
  const MAX_RESUMABLE_RUNS = 16;

  function runLogPath(runId) { return join(runsDir, `${runId}.events.jsonl`); }
  function runStatePath(runId) { return join(runsDir, `${runId}.state.json`); }

  // ------------------------------------------------------------------
  // 会话档服务端合并（消除「发消息后关页面 → 对话消失」的易失窗口）
  // ------------------------------------------------------------------
  // 背景：会话消息的持久化此前完全依赖客户端（chat-lite 消费事件后防抖 PUT
  // chat-store）。发起端在防抖窗口内被杀（关 App/浏览器/切后台被冻结）时，
  // 用户消息与 AI 回复都不会进入服务端会话档——任务虽在服务端跑完，重开页面
  // 却看不到这条对话。
  //
  // 做法：编排器在服务端把「用户消息 + 本轮 AI 产出」合并进服务端会话档。
  // **不直写文件**：经 server/adapter-registry 的 service 表取 chat-store 注册的
  // 访问器（mergeMessages 内部保证版本递增、索引广播、审计）——runner 不认识
  // <dataDir>/chat-store 的文件版式，换存储实现时这里零改动。
  const chatStoreService = () => options.registry?.getService?.('chat-store') ?? null;

  /**
   * 把消息合并进服务端会话档（幂等：按消息 id 去重；缺会话则建壳）。
   * 语义由 chat-store 的 mergeMessages 定义（本文件不再复制第二份）。
   * 返回是否实际写入（无新增内容时 false，不空转版本号）。
   */
  function mergeChatMessages(sessionId, title, messages, opts = {}) {
    const svc = chatStoreService();
    if (!svc?.mergeMessages) {
      audit({ op: 'chat-sync-skip', sessionId, reason: 'chat-store service unavailable' });
      return false;
    }
    try {
      return svc.mergeMessages(sessionId, title, messages, opts) === true;
    } catch (e) {
      audit({ op: 'chat-sync-fail', sessionId, error: String(e?.message ?? e).slice(0, 120) });
      return false;
    }
  }

  /** 「执行中」徽标上报（chat-store 的 loop 运行态；service 不可用时静默降级——
   *  徽标是可见性增强，缺失不影响任何主流程）。device 取发起端透传的 body.device。 */
  function reportLoopState(run, event) {
    try {
      const svc = options.registry?.getService?.('chat-loop-state');
      svc?.report?.(run.sessionId, event, { device: run.device ?? '编排服务端', phase: 'running' });
    } catch { /* 徽标链路失败静默 */ }
  }

  /** ---- P1 附件收件箱：附件落盘 dataDir/media/inbox/年-月/日/，AI 拿绝对路径用工具读 ----
   *  设计（2026-11-29 定稿）：消息体不带 base64，只带 {name,path,mime} 引用；
   *  永不自动清理（用户在面板/文件系统自行处理）。
   *  落盘逻辑两条链路共用（2026-11-30 事故修复）：runner /start（persistAttachments）
   *  与直连兜底端点 /api/agent/attachments/persist（chat-lite 回落通道）——此前回落
   *  直连的轮次附件完全不落盘，模型对收到的文件一无所知。 */
  function saveAttachmentsToInbox(sessionId, attachments) {
    const files = [];
    if (!Array.isArray(attachments)) return files;
    for (const a of attachments.slice(0, 10)) {
      try {
        const rawName = String(a?.name ?? 'attachment');
        const mime = String(a?.mime ?? '');
        // 图片：content 是 data URL（含前缀）；文本：textContent 原文
        let buf = null; let ext = '';
        if (typeof a?.content === 'string' && a.content.startsWith('data:')) {
          const b64 = a.content.slice(a.content.indexOf(',') + 1);
          buf = Buffer.from(b64, 'base64');
          const mimeMatch = /data:([^;,]+)/.exec(a.content);
          ext = (mimeMatch?.[1]?.split('/')?.pop() ?? '').replace('jpeg', 'jpg');
        } else if (typeof a?.textContent === 'string') {
          buf = Buffer.from(a.textContent, 'utf8');
          ext = 'txt';
        }
        if (!buf) continue;
        const now = new Date();
        const ym = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
        const day = String(now.getDate()).padStart(2, '0');
        const sid = randomBytes(3).toString('hex');
        const dir = resolve(dataDir, 'media', 'inbox', ym, day);
        mkdirSync(dir, { recursive: true });
        const stem = rawName.replace(/[\\/:*?"<>|]/g, '_').replace(/\.[^.]+$/, '').slice(0, 60) || 'attachment';
        const dotExt = ext ? '.' + ext : '';
        const file = join(dir, stem + '_' + sid + dotExt);
        writeFileSync(file, buf);
        files.push({ name: rawName, mime, size: buf.length, abs: file });
      } catch (e) {
        audit({ op: 'attachment-save-fail', sessionId: String(sessionId ?? ''), error: String(e?.message ?? e).slice(0, 120) });
      }
    }
    return files;
  }

  /** runner 路径：落盘 + 生成注入 prompt 的附件说明段（AI 拿绝对路径用工具读） */
  function persistAttachments(run, attachments) {
    const files = saveAttachmentsToInbox(run.sessionId, attachments);
    if (files.length === 0) return '';
    return [
      '本轮用户消息附带以下附件（已保存到电脑收件箱，永不自动删除）：',
      ...files.map((f) => '- ' + f.abs + '（' + (f.mime || '未知类型') + '，' + f.size + ' 字节）'),
      '请按附件类型自行选用工具处理：图片→look 工具（传上面的绝对路径）；文本/代码→files 工具读（或把绝对路径交给 bash cat）；需要把文件展示给用户→push_media。处理完再回答用户。',
    ].join('\n');
  }

function syncUserMessage(run, prompt, createdAt, userId, attachments) {
    if (!prompt?.trim()) return;
    // 附件回显元数据（2026-11-29）：白名单拣字段落档——图片带压缩缩略图（thumb，
    // 几 KB data URL），异机/刷新后 UI 同样可渲染缩略图；无 thumb 的降级为胶囊标识。
    // 只取 name/mime/size/thumb 四个安全字段，防脏数据（大 base64 原图绝不进会话档）。
    const attMeta = [];
    if (Array.isArray(attachments)) {
      for (const a of attachments.slice(0, 10)) {
        if (!a || typeof a !== 'object') continue;
        const name = String(a.name ?? '').slice(0, 120);
        if (!name) continue;
        const mime = String(a.mime ?? '').slice(0, 60);
        const size = Number(a.size) || 0;
        // thumb 白名单：必须是 data:image/* 的短字符串（<=64KB），否则丢弃走降级
        const rawThumb = typeof a.thumb === 'string' && a.thumb.startsWith('data:image/') && a.thumb.length <= 65536 ? a.thumb : '';
        attMeta.push(rawThumb ? { name, mime, size, thumb: rawThumb } : { name, mime, size });
      }
    }
    // P0 回显修复：优先复用前端传来的 user 消息 id（本地乐观渲染同 id），
    // 服务端落档与其合并为同一条——消灭双写。旧客户端无 userId 时回落 run id。
    mergeChatMessages(run.sessionId, null, [{
      id: (typeof userId === 'string' && userId) || `u-${run.id}`,
      role: 'user',
      content: prompt,
      createdAt: Number(createdAt) || Date.now(),
      ...(attMeta.length > 0 ? { attachments: attMeta } : {}),
    }], { createdAt });
  }

  /**
   * 本轮 AI 产出落档（每轮 engineTurn 收敛后调用；增量、幂等）。
   * 结构：text/thinking 聚合为 blocks（与前端 appendAssistantBlock 同形状），
   * 工具卡逐个落 tool 块（含结果回填），interactive/artifact 落对应块。
   */
  function syncTurnToSession(run, turnNo) {
    const seen = run.syncedSeq ?? 0;
    const evs = run.buffer.filter((e) => e.seq > seen);
    if (evs.length === 0) return;
    run.syncedSeq = evs[evs.length - 1].seq;
    // 归约规则抽到 reduce-blocks.mjs 纯函数（与 buildRunSnapshot 共用，语义不变）
    const { blocks, text } = reduceEventsToBlocks(evs);
    if (blocks.length === 0) return;
    mergeChatMessages(run.sessionId, null, [{
      id: run.assistantId,
      role: 'assistant',
      content: text,
      blocks,
      createdAt: run.turnStartedAt ?? Date.now(),
      ...(run.finished ? { endedAt: Date.now() } : {}),
    }], { mergeBlocks: true });
  }

  /**
   * SSE 订阅握手用的当前完整视图快照（快照优先：先发一帧全量，再补增量，
   * 消除手机弱网重连时的长重放）。blocks 取 buffer 中「已落档段」的归约结果。
   *
   * 完整性承诺：只有当 buffer 覆盖了从 1 到 syncedSeq 的全部已落档事件时才给
   * blocks——若 buffer 首事件 seq > syncedSeq（说明已落档段被 MAX_RUN_BUFFER
   * 裁剪掉了一部分），归约会丢开头的块，此时返回空 blocks 且 syncedSeq 置 0，
   * 让客户端回退全量重放（快照只承诺完整正确，不承诺覆盖）。
   */
  function buildRunSnapshot(run) {
    const syncedSeq = run.syncedSeq ?? 0;
    const firstSeq = run.buffer[0]?.seq;
    // buffer 为空且 syncedSeq>0：已落档段全部被裁剪 → 回退全量重放
    // buffer 首事件 seq > syncedSeq：落档段缺头部 → 同样回退
    const incomplete = syncedSeq > 0 && (firstSeq == null || firstSeq > 1);
    const blocks = incomplete ? [] : reduceEventsToBlocks(run.buffer.filter((e) => e.seq <= syncedSeq)).blocks;
    return {
      type: 'session.snapshot',
      seq: run.seq,
      syncedSeq: incomplete ? 0 : syncedSeq,
      assistantId: run.assistantId,
      sessionId: run.sessionId,
      phase: run.phase,
      finished: !!run.finished,
      blocks,
      pendingInteractions: {
        approvals: [...run.approvals.keys()],
        interactives: [...run.interactives.keys()],
      },
    };
  }

  /** 单条 SSE 写出：respect 背压，write()===false 时排队到 drain，避免慢客户端在 Node 缓冲无界增长。 */
  function writeFrame(res, frame) {
    try {
      if (res._agentPaused) {
        (res._agentQueue ??= []).push(frame);
        if (res._agentQueue.length > 2048) { res.destroy(); return; }
        return;
      }
      if (res.write(frame) === false) {
        res._agentPaused = true;
        // drain 恢复必须挂在 res 自身。此前误用 node:events 的 once(emitter, name, options)
        // ——第三参收 options 对象，传回调抛 ERR_INVALID_ARG_TYPE（floating rejection →
        // unhandledRejection，2026-11-27 晚 9826 两次实录），且回调永远挂不上：
        // 慢客户端（手机锁屏/后台）流被永久暂停，直到 2048 帧上限被 destroy。
        res.once('drain', () => {
          res._agentPaused = false;
          const q = res._agentQueue ?? [];
          res._agentQueue = [];
          for (const f of q) writeFrame(res, f);
        });
      }
    } catch { /* 断开由 close 回收 */ }
  }

  /** 冲刷 delta 合批缓冲（保序：把待发的 delta 帧合并后一次性扇出）。 */
  function flushFrames(run) {
    if (run.frameTimer) { clearTimeout(run.frameTimer); run.frameTimer = null; }
    const frames = run.pendingFrames;
    if (!frames || frames.length === 0) return;
    run.pendingFrames = [];
    const combined = frames.join('');
    for (const res of [...run.subs]) writeFrame(res, combined);
  }

  /** 事件先落盘再扇出。返回全局递增 seq（=Last-Event-Id 续传游标）。
   *  性能：常开 fd 追加（去掉逐事件 statSync/open）、序列化只做一次；
   *  message.delta/reasoning 按 ~16ms 合批扇出，非 delta 事件冲刷后即刻发出。 */
  function emitEvent(run, kind, payload) {
    run.seq += 1;
    const ev = { seq: run.seq, kind, payload, at: Date.now() };
    run.buffer.push(ev);
    // buffer 裁剪：只保留 > 已同步游标的事件 + 上限（syncTurnToSession 只吃未同步段）
    if (run.buffer.length > MAX_RUN_BUFFER) {
      const seen = run.syncedSeq ?? 0;
      while (run.buffer.length > MAX_RUN_BUFFER && run.buffer[0] && run.buffer[0].seq <= seen) run.buffer.shift();
      if (run.buffer.length > MAX_RUN_BUFFER) run.buffer.splice(0, run.buffer.length - MAX_RUN_BUFFER);
    }
    // 落盘：常开 fd + 内存 size 计数，去掉逐事件 statSync/open；单次序列化复用给 SSE
    const data = JSON.stringify(ev);
    try {
      if (run.logFd == null) {
        mkdirSync(runsDir, { recursive: true });
        const p = runLogPath(run.id);
        run.logFd = openSync(p, 'a');
        const st = statSync(p, { throwIfNoEntry: false });
        run.logSize = st?.size ?? 0;
      }
      const bytes = Buffer.byteLength(data) + 1; // +1 = '\n'
      if (run.logSize + bytes <= RUN_LOG_MAX_BYTES) {
        writeSync(run.logFd, `${data}\n`);
        run.logSize += bytes;
      }
    } catch { /* 日志失败不阻断执行 */ }
    // 扇出：delta/reasoning/args.delta 合批（高频率增量类），其余先冲刷再发（保序）
    const frame = `id: ${ev.seq}\nevent: agent\ndata: ${data}\n\n`;
    if (kind === 'message.delta' || kind === 'message.reasoning' || kind === 'tool.args.delta') {
      (run.pendingFrames ??= []).push(frame);
      if (!run.frameTimer) run.frameTimer = setTimeout(() => flushFrames(run), DELTA_FLUSH_MS);
    } else {
      flushFrames(run);
      for (const res of [...run.subs]) writeFrame(res, frame);
    }
    return ev;
  }

  /** 续传重放：活跃 run 直接从内存 buffer 取（去掉整文件 read+parse）；buffer 已被裁到边界时回退磁盘。 */
  function eventsForReplay(run, fromSeq) {
    const buf = run.buffer;
    if (buf.length > 0 && buf[0].seq <= fromSeq + 1) return buf.filter((e) => e.seq > fromSeq);
    return readRunEvents(run.id, fromSeq);
  }

  /** 读取 run 事件日志（重放回退）；fromSeq 之后的返回。
   *  增量读：行首即 `"seq":N`（emitEvent 序列化顺序固定），先用前缀轻解析跳过
   *  已覆盖行——避免大日志重连时对每一行做完整 JSON.parse（O(N) parse → 只解析尾部）。 */
  function readRunEvents(runId, fromSeq = 0) {
    const file = runLogPath(runId);
    if (!existsSync(file)) return [];
    const out = [];
    try {
      const text = readFileSync(file, 'utf8');
      for (const line of text.split('\n')) {
        if (line.length < 12) continue;
        // 轻量前缀判定：{"seq":N  的 N 与 fromSeq 比较，无需 parse 整行
        const m = /^\{"seq":(\d+)/.exec(line);
        if (m && Number(m[1]) <= fromSeq) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.seq > fromSeq) out.push(ev);
        } catch { /* 跳过损坏行 */ }
      }
    } catch { /* 读失败返回空 */ }
    return out;
  }

  // ------------------------------------------------------------------
  // 引擎调用（服务端）：runner 零引擎知识，只按 engineId 查通用注册表调用适配器。
  // resolveModel / runTurn / complete / contextWindow 全在引擎插件的 server 半边。
  // ------------------------------------------------------------------
  const registry = options.registry;

  // 注册编排协议工具（仅 interactive：它依赖 run.interactives 挂起表，属编排层原语）。
  // 领域工具由各插件 server 半边自注册；重复注册由 registry fail-fast。
  if (registry) {
    registerOrchestrationTools(registry, { askInteractive });
    // auto_title_config：智能起名开关/专用模型配置（2026-12-08 晚）。
    // 默认关闭——AI 不主动配置就不开启；开启后首轮结束才生成标题。
    // 放在 runner 里注册（orchestration-tools 无 kv 句柄）：直接复用 readKvSync/writeKvSync。
    if (registry.registerTool && !registry.getTool?.('auto_title_config')) {
      registry.registerTool({
        name: 'auto_title_config',
        noApproval: true,
        descriptor: {
          type: 'function',
          function: {
            name: 'auto_title_config',
            description:
              '查看或设置「首轮对话结束自动生成会话标题」功能。不传任何参数=查看当前配置；' +
              '传 enabled=true 开启（可同时指定 providerId+modelId 用专用模型起名，缺省跟随会话当前模型）；' +
              '传 enabled=false 关闭。配置持久化，全局生效。',
            parameters: {
              type: 'object',
              properties: {
                enabled: { type: 'boolean', description: '是否开启自动起名（缺省=仅查看）' },
                providerId: { type: 'string', description: '专用供应商 id（可选，如 prov-localhost-9850）' },
                modelId: { type: 'string', description: '专用模型 id（可选，如 kimi-k3）' },
              },
            },
          },
        },
        invoke: async ({ args }) => {
          const cur = normalizeAutoTitle(readKvSync('agent-runner', 'auto-title'));
          const hasSet = args && (args.enabled !== undefined || args.providerId !== undefined || args.modelId !== undefined);
          if (hasSet) {
            const next = normalizeAutoTitle({
              enabled: args.enabled !== undefined ? args.enabled === true : cur.enabled,
              providerId: args.providerId !== undefined ? args.providerId : cur.providerId,
              modelId: args.modelId !== undefined ? args.modelId : cur.modelId,
            });
            writeKvSync('agent-runner', 'auto-title', next);
            const saved = normalizeAutoTitle(readKvSync('agent-runner', 'auto-title'));
            const mode = saved.enabled ? (saved.providerId || saved.modelId ? `已开启（专用模型 ${saved.providerId || '(默认供应商)'}/${saved.modelId || '(供应商默认)'}）` : '已开启（跟随会话当前模型）') : '已关闭';
            return { ok: true, stdout: `自动起名配置已保存：${mode}`, stderr: '', config: saved };
          }
          const mode = cur.enabled ? (cur.providerId || cur.modelId ? `开启（专用模型 ${cur.providerId || '(默认供应商)'}/${cur.modelId || '(供应商默认)'}）` : '开启（跟随会话当前模型）') : '关闭（默认；AI 可用本工具开启）';
          return { ok: true, stdout: `自动起名当前配置：${mode}`, stderr: '', config: cur };
        },
      });
    }
    // guardrail_set：AI 可读写的循环护栏配置（2026-12-09）。
    // 默认 5 秒时间窗、支持关闭（repeatWindowSeconds=0）、AI 可配置（如任务需
    // 长间隔监测时临时调大，或显式关闭避免误拦）。复用 readGuardrail/writeKvSync
    // （同 auto_title_config 模式，runner 自带 kv 句柄）。参数用秒（×1000 落 ms）。
    if (registry.registerTool && !registry.getTool?.('guardrail_set')) {
      registry.registerTool({
        name: 'guardrail_set',
        noApproval: true,
        descriptor: {
          type: 'function',
          function: {
            name: 'guardrail_set',
            description:
              '查看或设置「循环护栏」配置（防失控空转 + 重复调用时间窗）。不传任何参数=查看当前配置；' +
              '传 enabled=false 关闭护栏（不设轮数/次数上限，慎用）；' +
              'repeatWindowSeconds=重复调用护栏的时间窗（秒，默认 5；0=关闭时间窗=逐字重复即拦；' +
              '调大适合 sleep→read 等长间隔监测，避免同参复用被误判收敛）。' +
              'maxTurns/maxToolCalls=单次任务轮数/工具调用上限。配置持久化，新 run 生效。',
            parameters: {
              type: 'object',
              properties: {
                enabled: { type: 'boolean', description: '是否开启循环护栏（false=不设轮数/次数上限）' },
                repeatWindowSeconds: { type: 'number', description: '重复调用时间窗（秒，默认 5；0=关闭时间窗）' },
                maxTurns: { type: 'number', description: '单次任务最多连续对话轮数' },
                maxToolCalls: { type: 'number', description: '单次任务最多工具调用总次数' },
              },
            },
          },
        },
        invoke: async ({ args }) => {
          const cur = readGuardrail();
          const hasSet = args && (args.enabled !== undefined || args.repeatWindowSeconds !== undefined || args.maxTurns !== undefined || args.maxToolCalls !== undefined);
          if (hasSet) {
            const next = normalizeGuardrail({
              enabled: args.enabled !== undefined ? args.enabled === true : cur.enabled,
              repeatWindowMs: args.repeatWindowSeconds !== undefined ? Math.round(Number(args.repeatWindowSeconds) * 1000) : cur.repeatWindowMs,
              maxTurns: args.maxTurns !== undefined ? args.maxTurns : cur.maxTurns,
              maxToolCalls: args.maxToolCalls !== undefined ? args.maxToolCalls : cur.maxToolCalls,
            });
            writeKvSync('agent-runner', 'guardrail', next);
            const saved = normalizeGuardrail(readKvSync('agent-runner', 'guardrail'));
            const ms = Number(saved.repeatWindowMs ?? GUARDRAIL_DEFAULTS.repeatWindowMs);
            const win = ms <= 0 ? '关闭（逐字重复即拦）' : `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}秒`;
            return { ok: true, stdout: `护栏配置已保存：${saved.enabled ? `开启（${saved.maxTurns}轮/${saved.maxToolCalls}次，重复时间窗 ${win}）` : '关闭（不限）'}`, stderr: '', config: { ...saved, repeatWindowSeconds: Math.round(ms / 1000) } };
          }
          const ms = Number(cur.repeatWindowMs ?? GUARDRAIL_DEFAULTS.repeatWindowMs);
          const win = ms <= 0 ? '关闭（逐字重复即拦）' : `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}秒`;
          return { ok: true, stdout: `护栏当前配置：${cur.enabled ? `开启（${cur.maxTurns}轮/${cur.maxToolCalls}次，重复时间窗 ${win}）` : '关闭（不限）'}`, stderr: '', config: { ...cur, repeatWindowSeconds: Math.round(ms / 1000) } };
        },
      });
    }
  }

  function engineTurn(run, args) {
    // 参数增量转发（流式预览）：支持 onToolArgsDelta 的引擎逐帧回调 → tool.args.delta
    // 事件扇出（real 走 OpenAI tool_call 分片；codebuddy 走 CLI input_json_delta）。
    // 合批与 message.delta 同队列（高频率），避免事件洪峰。
    // model 必须显式透传（9c95019 重构时误删导致 real-engine runTurn 收到
    // undefined，`model.activeModel` 直接 TypeError——真实引擎会话全挂）。
    return run.engine.runTurn({
      model: run.model,
      ...args,
      // 会话级思考档位（仅合法值透传）：引擎据此覆盖模型能力表默认；空串=跟随。
      ...(run.thinking ? { thinking: run.thinking } : {}),
      ...(['real', 'codebuddy'].includes(run.engine.id) || !run.engine.id
        ? { onToolArgsDelta: (callId, delta) => emitEvent(run, 'tool.args.delta', { sessionId: run.sessionId, messageId: run.assistantId, callId, delta }) }
        : {}),
    });
  }

  // ------------------------------------------------------------------
  // 工具调用（服务端直连各工具 server 半边；loopback HTTP 沿用其门禁/审计）
  // ------------------------------------------------------------------
  function parseArgs(raw) {
    try {
      const p = JSON.parse(raw || '{}');
      return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
    } catch { return {}; }
  }

  function capText(text, cap = FEEDBACK_CAP) {
    if (text.length <= cap) return text;
    return `${text.slice(0, cap / 2)}\n…[输出过长已截断 ${text.length}B]…\n${text.slice(-cap / 2)}`;
  }

  /** 服务端直调工具端点（loopback）。带系统 Bearer + approved 标记；
   *  agent-bash 的 mode/审计裁决原样生效（我们不绕过）。
   *  端口：宿主进程自身监听口（PORT env，prod-server 直跑时设置；缺省 9825=生产档，对齐 prod-server）。 */
  const selfPort = Number(process.env.PORT ?? 9825);

  async function callToolEndpoint(path, body, signal) {
    const headers = { 'Content-Type': 'application/json' };
    const token = ensureSystemToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const resp = await undiciFetch(`http://127.0.0.1:${selfPort}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
      dispatcher: toolCallAgent,
    });
    const text = await resp.text().catch(() => '');
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    return { status: resp.status, ok: resp.ok, json };
  }

  /** 服务端生命周期钩子（原 agent-loop 的 onSessionStart/PreToolUse/PostToolUse/onTurnEnd）。
   *  走 hook-bridge 的 /api/hooks/*，系统 Bearer 与工具同通道；钩子失败不影响编排。 */
  function fireHook(endpoint, body) {
    void callToolEndpoint(`/api/hooks/${endpoint}`, body).catch(() => undefined);
  }

  /** files 只读（GET /api/fs/list|read|roots） */
  async function fsGet(path, signal) {
    const headers = {};
    const token = ensureSystemToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const resp = await fetch(`http://127.0.0.1:${selfPort}${path}`, { headers, signal });
    const json = await resp.json().catch(() => null);
    return { status: resp.status, ok: resp.ok, json };
  }

  // ------------------------------------------------------------------
  // kv 访问：经 service 表取 kv-store 注册的实现（不自己开 sqlite、不复制表结构）。
  // ledger 适配器复用这些 helper；ledger-core.cjs 仍是计算单一权威。
  // ------------------------------------------------------------------
  const kvService = () => options.registry?.getService?.('kv-store') ?? null;

  function readKvSync(ns, key) {
    try { return kvService()?.get(ns, key) ?? null; } catch { return null; }
  }
  function writeKvSync(ns, key, value) {
    try { kvService()?.set(ns, key, value); } catch { /* 写失败按业务错误返回 */ }
  }
  /** 返回匹配前缀的 key（去掉 `ns.` 前缀），供 ledger 适配器枚举账目。 */
  function kvKeys(ns, prefix) {
    try { return kvService()?.keysWithPrefix(ns, prefix) ?? []; } catch { return []; }
  }

  /** 循环护栏当前配置：kv 持久化（agent-runner/guardrail），读不到/坏数据回落默认。run 发起时快照。 */
  function readGuardrail() {
    try { return normalizeGuardrail(readKvSync('agent-runner', 'guardrail')); } catch { return { ...GUARDRAIL_DEFAULTS }; }
  }

  /**
   * 执行单个工具调用：按工具名查通用注册表（适配器由工具插件注册），runner 零工具知识。
   * 返回 { ok, stdout, stderr, exitCode, durationMs, truncated, denied }。
   */
  async function execTool(run, call, signal) {
    const name = call.name;
    const args = parseArgs(call.arguments);
    const adapter = registry?.getTool?.(name);
    if (!adapter) return { ok: false, stdout: '', stderr: `工具 ${name} 未注册` };
    try {
      return await adapter.invoke({
        name, args, run, call, signal,
        capText,
        // 平台能力注入：领域工具在各自插件里，但 loopback 调用/事件/交互/kv 由 runner
        // 在调用期提供（工具插件不认识宿主内部实现）。与前端 SlotHostApi 同一原则。
        host: {
          callEndpoint: callToolEndpoint,
          get: fsGet,
          emit: emitEvent,
          interactive: askInteractive,
          kv: { get: readKvSync, set: writeKvSync, keys: kvKeys },
        },
      });
    } catch (err) {
      if (signal?.aborted) throw new Error('INTERRUPTED');
      return { ok: false, stdout: '', stderr: err instanceof Error ? err.message : String(err) };
    }
  }


  // ------------------------------------------------------------------
  // 审批（服务端挂起；任意在线设备回填，先到先得；超时自动拒绝，窗口见 APPROVAL_TIMEOUT_MS）
  // ------------------------------------------------------------------
  function askApproval(run, call, command) {
    return new Promise((resolveDecision) => {
      const callId = call.id;
      const timer = setTimeout(() => {
        if (run.approvals.has(callId)) {
          run.approvals.delete(callId);
          emitEvent(run, 'tool.approval.resolved', { sessionId: run.sessionId, messageId: run.assistantId, callId, decision: 'deny', autoRejected: true, timeout: true });
          resolveDecision('timeout');
        }
      }, APPROVAL_TIMEOUT_MS);
      run.approvals.set(callId, {
        resolve: (decision) => {
          clearTimeout(timer);
          resolveDecision(decision);
        },
        call,
        command,
      });
      emitEvent(run, 'tool.approval.required', { sessionId: run.sessionId, messageId: run.assistantId, callId, name: call.name, command, argsJson: call.arguments });
      // 通知兜底（2026-12-07 审批离线可达）：全设备离线时用户回不来，审批会白等超时。
      // 挂起即发 notification.required，notification-center 前端消费转系统通知/toast，
      // 把人拉回会话点批准。只通知不阻塞：失败静默审计，绝不影响审批挂起本身。
      try {
        emitEvent(run, 'notification.required', {
          sessionId: run.sessionId,
          messageId: run.assistantId,
          callId,
          title: '需要你的审批',
          body: String(call.name ?? '工具') + (command ? '：' + String(command).slice(0, 80) : ''),
          level: 'warn',
        });
        audit({ op: 'approval-notify', runId: run.id, callId, sessionId: run.sessionId });
      } catch (e) {
        audit({ op: 'approval-notify-fail', runId: run.id, callId, error: String(e?.message ?? e).slice(0, 120) });
      }
    });
  }

  function askInteractive(run, call, args, signal) {
    return new Promise((resolveAnswer) => {
      const callId = call.id;
      const timer = setTimeout(() => {
        if (run.interactives.has(callId)) {
          run.interactives.delete(callId);
          resolveAnswer(JSON.stringify({ __timeout: true }));
        }
      }, APPROVAL_TIMEOUT_MS);
      run.interactives.set(callId, {
        resolve: (answer) => { clearTimeout(timer); resolveAnswer(answer); },
      });
      emitEvent(run, 'interactive.required', { sessionId: run.sessionId, messageId: run.assistantId, callId, kind: args.kind ?? 'question', title: args.title ?? '', options: args.options ?? [], fields: args.fields ?? [] });
      if (signal?.aborted) resolveAnswer(JSON.stringify({ __timeout: true }));
    });
  }

  // ------------------------------------------------------------------
  // 上下文压缩（服务端版；对齐前端 agent-loop §5.2 语义）
  // ------------------------------------------------------------------

  /** 窗口解析：优先 start payload 显式窗口 → 引擎适配器 contextWindow → 默认 */
  function resolveCtxWindow(run) {
    if (run.ctxWindow > 0) return run.ctxWindow;
    const win = Number(run.engine?.contextWindow?.(run.model) ?? 0);
    if (Number.isFinite(win) && win > 0) { run.ctxWindow = win; return win; }
    run.ctxWindow = 200_000;
    return 200_000;
  }

  /** 非流式补全（压缩摘要专用）：委托引擎适配器 complete，runner 不认识上游协议。 */
  function compactComplete(run, req) {
    return run.engine.complete({ model: run.model, ...req });
  }

  /**
   * 每轮引擎调用前触发压缩（对齐前端 agent-loop）：
   * 水位（真实 usage 优先，字符估算兜底）达阈值 + 未熔断 + 未在压 → compactShadow。
   * 非破坏：失败回滚原 shadow，任务继续（context.compact-failed 事件可见）。
   */
  async function maybeCompact(run) {
    const { sessionId, assistantId } = run;
    const policy = run.ctxPolicy;
    if (!policy.autoCompact || run.compacting || run.acc.exhausted) return;
    const window = resolveCtxWindow(run);
    if (!run.acc.shouldCompact(window, policy.threshold, run.shadow)) return;
    run.compacting = true;
    emitEvent(run, 'context.compacting', {
      sessionId, messageId: assistantId,
      estimatedTokens: run.acc.lastInput > 0 ? run.acc.lastInput : estimateTokens(run.shadow),
      window,
    });
    try {
      const outcome = await compactShadow(run.shadow, window, policy.keepRecent, (req) => compactComplete(run, req));
      if (outcome.ok) {
        run.acc.resetLast();
        emitEvent(run, 'context.compacted', {
          sessionId, messageId: assistantId,
          summary: outcome.summary, removedMessages: outcome.removedMessages,
          tokensBefore: outcome.tokensBefore, tokensAfter: outcome.tokensAfter, at: Date.now(),
        });
      } else if (outcome.error !== 'range-too-small') {
        emitEvent(run, 'context.compact-failed', { sessionId, messageId: assistantId, reason: outcome.error ?? 'unknown' });
      }
      // range-too-small：静默跳过（下一轮消息增多后区间可选再压），不打扰 UI
    } catch (err) {
      emitEvent(run, 'context.compact-failed', { sessionId, messageId: assistantId, reason: String(err?.message ?? err).slice(0, 200) });
    } finally {
      run.compacting = false;
    }
  }

  /** usage 采集：engineTurn 返回的真实 usage 优先（流末帧），否则按 shadow 估算 */
  function noteUsage(run, wireUsage) {
    const input = Number(wireUsage?.prompt_tokens ?? 0);
    if (input > 0) run.acc.add(input);
    else run.acc.add(estimateTokens(run.shadow));
    // 压缩后冷却期结束判断：刚压缩完又立刻超阈 → 熔断（对齐 notePostCompactRound）
    const window = resolveCtxWindow(run);
    run.acc.notePostCompactRound(run.acc.lastInput >= window * run.ctxPolicy.threshold);
  }

  // ------------------------------------------------------------------
  // 编排主循环（前端 agent-loop 的服务端移植；事件形状保持一致）
  // ------------------------------------------------------------------
  /** message.done 幂等发射：中断路径可能多处触发（interrupt 端点先发一次、
   *  runLoop 的 aborted 检查/catch 再发一次——2026-11-27 实录同帧双发），
   *  以 run 为粒度去重，首个事件定生死。 */
  function emitRunDone(run, extra = {}) {
    if (run.doneEmitted) return;
    run.doneEmitted = true;
    emitEvent(run, 'message.done', { sessionId: run.sessionId, messageId: run.assistantId, ...extra });
  }

  async function runLoop(run) {
    // 「执行中」徽标（2026-11-27）：run 进入主循环即向 chat-store 上报 start，
    // finishRun 时 done。经 adapter-registry 的 chat-loop-state service 同进程直调
    // （写消息的 mergeMessages 同一通道），SSE 扇出让全设备侧栏徽标即时亮/灭。
    reportLoopState(run, 'start');
    // 心跳（2026-11-28）：此前只有 start/done 两报，chat-store 20s 无心跳即 GC 摘牌——
    // 长 bash / 浏览器 / sleep 等工具执行期间「执行中」徽标会中途消失（chat_history
    // read 的 running 状态同样失真）。10s 一跳（< 20s 超时）保活，finishRun 统一清理。
    run.heartbeatTimer = setInterval(() => {
      try { reportLoopState(run, 'heartbeat'); } catch { /* 徽标链路失败静默 */ }
    }, 10_000);
    run.heartbeatTimer.unref?.();
    const { sessionId, assistantId } = run;
    const signal = run.controller.signal;
    let turn = 0; // try 块外声明：catch/finally 的 syncTurnToSession 也要引用
    let finalAssistantText = ''; // 本 run 最终正文（空回复自愈后）；会话结束反思用
    try {
      fireHook('session-start', { sessionId });
      // 工具表：start 时已装配 run.toolDefs（静态表 + MCP 聚合补入）；此处兜底重建
      const toolDefs = run.toolDefs?.length ? run.toolDefs : buildServerToolDefs(run);
      let totalToolCalls = 0;
      const toolFailStreak = new Map();
      let toolOnlyStreak = 0;
      let autoContinueLeft = 3;
      // agent 型引擎（CLI 自持工具循环）在 runTurn 内部就执行完工具：工具卡只能由
      // 引擎帧驱动实时落位——等 turn 收敛再统一发，整轮的工具卡就全堆到正文之后了
      // （实测现象：CodeBuddy 一轮里 26 次调用全排在回复末尾）。这两张表记下已实时
      // 流出的 callId，runner 自己的回放段据此去重，保证每个调用只发一次卡/结果。
      const streamedCards = new Set();
      const streamedResults = new Set();
      // 本 run 已派发（真实执行）过的调用签名（name+arguments）——重复调用护栏的去重源。
      // 2026-12-09 时间窗化：Set 改 Map（key→lastCallAt 时间戳），支持「sleep→read 轮询」
      // 等间隔监测的合法复用（距上次派发 ≥ repeatWindowMs 放行执行，防空转语义不变）。
      const dispatchedCalls = new Map();
      const onToolCall = (c) => {
        if (!c?.id) return;
        streamedCards.add(c.id);
        emitEvent(run, 'tool.card', {
          sessionId, messageId: assistantId, callId: c.id, name: c.name || 'tool',
          command: summarizeCall({ name: c.name || 'tool', arguments: c.arguments ?? '{}' }),
          argsJson: c.arguments,
        });
      };
      const onToolResult = (r) => {
        if (!r?.id) return;
        streamedResults.add(r.id);
        emitEvent(run, 'tool.result', {
          sessionId, messageId: assistantId, callId: r.id,
          status: r.success === false ? 'error' : 'done',
          stdout: capText(String(r.result ?? '')),
        });
      };
      // ---- goal 闭环（2026-12-09，P2/P3：验收轮+自动续跑，Codex Goal 模式同款）----
      // 位置说明：本段 helper 定义在 runLoop 主循环外；收敛分支（无工具调用的 break 前）
      // 调 goalGate() 检查 /goal 目标状态——仍 active 则注入验收提示词并 continue
      // 续跑（模型在下一轮对照目标自查：确凿达成→session_goal(done)；未达→继续推进）。
      // goalCycles 防死循环：每 run 最多驱动 3 轮验收续跑；达成/放弃后本函数返回 false 放行收敛。
      const GOAL_MAX_CYCLES = 3; // 续跑总轮数上限（自查+裁判驱动合计）
      const GOAL_MAX_JUDGE = 2; // 外部验收裁决次数上限
      let goalCycles = 0;
      let goalJudges = 0;
      const goalRead = () => {
        try {
          const g = readKvSync('chat-commands', `goal.${run.sessionId}`);
          return (g && typeof g.text === 'string' && g.status === 'active') ? g : null;
        } catch { return null; }
      };
      /** 外部验收裁判：独立 AI 调用裁决目标是否达成。返回 {done, gaps}；失败返回 null（放行收敛，宁缺勿滥）。
       * 2026-12-09 修复：原守卫 !run.model 静默返回不留痕（冒烟实测裁判层从未执行）——
       *  ①model 缺失时经 real 引擎 resolveModel({}) 兜底解析（active provider 缺省路径）；
       *  ②仍缺或引擎无 complete → 审计留痕 goal-judge-skip（静默失效违反可观测原则）。 */
      const goalJudge = async (goal, finalText) => {
        if (goalJudges >= GOAL_MAX_JUDGE) {
          audit({ op: 'goal-judge-skip', sessionId: run.sessionId, reason: 'judge-limit' });
          return null;
        }
        if (!run.engine?.complete) {
          audit({ op: 'goal-judge-skip', sessionId: run.sessionId, reason: 'no-engine-complete' });
          return null;
        }
        if (!run.model) {
          // 兜底：用 real 引擎解析缺省模型（active provider），解析成功即接管裁决
          try {
            const realEngine = registry?.getEngine?.('real');
            const resolved = realEngine?.resolveModel?.({}) ?? null;
            if (resolved) run.model = resolved;
          } catch { /* 解析失败走下方留痕 */ }
          if (!run.model) {
            audit({ op: 'goal-judge-skip', sessionId: run.sessionId, reason: 'no-model' });
            return null;
          }
        }
        goalJudges += 1;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20_000);
        timer.unref?.();
        try {
          const system = '你是目标验收裁判。给定「目标」和「执行 AI 的最终产出」，独立判断目标是否已全面达成。' +
            '注意：产出里包含执行 AI 的全部过程（工具调用结果、正文）。只有当产出示踪目标的核心要求均有确凿完成证据时才判 done。' +
            '执行 AI 自称完成但无证据支撑的，不算。只输出一行 JSON，格式 {"done":true|false,"gaps":"未达成时的缺口，一句话"}，不要任何其他文字。';
          const user = `目标：${goal.text.slice(0, 600)}\n\n执行 AI 的最终产出（含过程痕迹）：\n${String(finalText ?? '').slice(0, 4000)}`;
          const r = await run.engine.complete({
            model: run.model,
            system, user,
            maxTokens: 200,
            signal: controller.signal,
          });
          const m = /\{[\s\S]*}/.exec(String(r?.text ?? ''));
          if (!m) {
            audit({ op: 'goal-judge-fail', sessionId: run.sessionId, judge: goalJudges, error: 'no-json-in-output', raw: String(r?.text ?? '').slice(0, 80) });
            return null;
          }
          const parsed = JSON.parse(m[0]);
          const done = parsed?.done === true;
          audit({ op: 'goal-judge', sessionId: run.sessionId, judge: goalJudges, verdict: done ? 'done' : 'gaps', gaps: String(parsed?.gaps ?? '').slice(0, 120) });
          return { done, gaps: String(parsed?.gaps ?? '').slice(0, 300) };
        } catch (e) {
          audit({ op: 'goal-judge-fail', sessionId: run.sessionId, judge: goalJudges, error: String(e?.message ?? e).slice(0, 80) });
          return null;
        } finally { clearTimeout(timer); }
      };
      const goalGate = async () => {
        const goal = goalRead();
        if (!goal) return false; // 无目标/已done/已放弃：放行收敛
        if (goalCycles > 0) {
          // 自查续跑后仍 active：外部裁判裁决
          const verdict = await goalJudge(goal, finalAssistantText);
          if (verdict?.done) {
            writeKvSync('chat-commands', `goal.${run.sessionId}`, { ...goal, status: 'done' });
            audit({ op: 'goal-judge-pass', sessionId: run.sessionId });
            run.shadow.push({ role: 'user', content: '（系统：目标验收裁判判定目标已全面达成，已自动标记完成。请向用户汇报完成摘要，不要再调用工具。）' });
            emitEvent(run, 'message.continued', { sessionId, messageId: assistantId, attempt: goalCycles, max: GOAL_MAX_CYCLES, reason: 'goal-judge-pass' });
            return true; // 拦一次让 AI 汇报完成摘要；下次收敛时目标已 done→放行
          }
          if (verdict && goalCycles < GOAL_MAX_CYCLES) {
            // 未达成：注入缺口反馈续跑
            goalCycles += 1;
            audit({ op: 'goal-verify-cycle', sessionId: run.sessionId, cycle: goalCycles, source: 'judge' });
            emitEvent(run, 'message.continued', { sessionId, messageId: assistantId, attempt: goalCycles, max: GOAL_MAX_CYCLES, reason: 'goal-judge-gaps' });
            run.shadow.push({
              role: 'user',
              content: `（系统提示：当前日期时间 ${new Date().toLocaleString('zh-CN', { hour12: false })}，宿主本地时区。）\n（系统：独立验收裁判判定目标尚未达成。缺口：${verdict.gaps || '（未说明）'}。请直接继续推进目标——针对缺口干活（继续调用所需工具），不要询问用户是否继续，不要重复已完成的部分。）`,
            });
            return true;
          }
          // 裁决失败/达上限：注入汇报指令放行收敛
          run.shadow.push({
            role: 'user',
            content: `（系统提示：当前日期时间 ${new Date().toLocaleString('zh-CN', { hour12: false })}，宿主本地时区。）\n（系统：目标「${goal.text.slice(0, 60)}」的自动验收续跑已达上限（自查+外部裁判共 ${GOAL_MAX_CYCLES} 轮）。请基于当前进展直接向用户汇报：已完成的部分、剩余缺口、建议的下一步；不要继续调用工具。）`,
          });
          audit({ op: 'goal-cycle-limit', sessionId: run.sessionId, cycles: goalCycles });
          return false;
        }
        // 第 1 次：模型自查
        goalCycles += 1;
        audit({ op: 'goal-verify-cycle', sessionId: run.sessionId, cycle: goalCycles, source: 'self' });
        emitEvent(run, 'message.continued', { sessionId, messageId: assistantId, attempt: goalCycles, max: GOAL_MAX_CYCLES, reason: 'goal-verify' });
        run.shadow.push({
          role: 'user',
          content: `（系统提示：当前日期时间 ${new Date().toLocaleString('zh-CN', { hour12: false })}，宿主本地时区。）\n（系统：goal 自动验收轮 ${goalCycles}/${GOAL_MAX_CYCLES}。请对照会话目标逐条验收：「${goal.text.slice(0, 300)}」\n` +
            '- 已全面达成且有确凿证据（工具返回的验证结果/测试通过等）→ 调用 session_goal 工具 action=done，然后向用户汇报完成摘要；\n' +
            '- 未达成 → 用一两句话说明缺口，然后直接继续推进目标（继续调用所需工具干活），不要询问用户是否继续；\n' +
            '- 确实被阻塞（需用户决策/权限不足）→ 说明阻塞点并停下。\n' +
            '严禁缩小或降低目标的验收标准；做计划、重新措辞不算进展。）',
        });
        return true; // 拦下收敛：主循环 continue，带着验收提示词再干
      };
      for (; !signal.aborted; turn += 1) {
        run.turnStartedAt = Date.now();
        // 触发压缩（先压再请求；水位达阈值 + 未熔断；失败非破坏回滚）
        await maybeCompact(run);
        if (signal.aborted) { emitRunDone(run, { interrupted: true }); return; }
        const gr = run.guardrail ?? GUARDRAIL_DEFAULTS;
        if (gr.enabled && (turn >= gr.maxTurns || totalToolCalls >= gr.maxToolCalls)) {
          run.shadow.push({
            role: 'user',
            content: `（系统：本轮任务已连续运行 ${turn} 轮、${totalToolCalls} 次工具调用，达到安全上限（轮数上限 ${gr.maxTurns}、工具调用上限 ${gr.maxToolCalls}）。` +
              '请立即停止继续调用工具，基于已获得的信息给出当前结论与后续建议；若任务确实未完成，请明确说明剩余步骤，由用户决定是否继续。）',
          });
          const r = await engineTurn(run, { messages: run.shadow, tools: [], signal });
          run.shadow.push({ role: 'assistant', content: r.text });
          emitEvent(run, 'message.delta', { sessionId, messageId: assistantId, delta: r.text });
          emitRunDone(run, { finishReason: 'stop' });
          emitEvent(run, 'loop.done', { sessionId, messageId: assistantId, turns: turn, guardLimit: true });
          syncTurnToSession(run, turn);
          return;
        }
        const result = await engineTurn(run, {
          messages: run.shadow,
          tools: toolDefs,
          signal,
          onDelta: (delta) => emitEvent(run, 'message.delta', { sessionId, messageId: assistantId, delta }),
          onReasoning: (delta) => emitEvent(run, 'message.reasoning', { sessionId, messageId: assistantId, delta }),
          onRetry: (attempt, maxAttempts) => emitEvent(run, 'stream.retry', { sessionId, messageId: assistantId, attempt, maxAttempts }),
          onToolCall,
          onToolResult,
        });
        if (signal.aborted) { emitRunDone(run, { interrupted: true }); syncTurnToSession(run, turn); return; }
        // 本轮 AI 产出落服务端会话档（幂等增量）：发起端被杀也留痕
        syncTurnToSession(run, turn);
        // usage 采集：压缩触发基准（真实 usage 优先，估算兜底）
        noteUsage(run, result.usage);
        // ai.usage 事件（spec §4.1）：ContextMeter/速率展示的数据源——与 real-engine
        // 同款 buildUsagePayload（缓存字段提取链对齐 simple_ai）。
        emitEvent(run, 'ai.usage', buildUsagePayload({
          sessionId, messageId: assistantId,
          messages: run.shadow,
          wireUsage: result.usage ?? null,
          model: run.model?.activeModel,
          maxInputTokens: resolveCtxWindow(run),
          startedAt: run.turnStartedAt ?? Date.now(),
        }));
        // 上下文水位快照：ContextMeter 数据源（真实 usage 优先，字符估算兜底；spec §5.2）
        {
          const window = resolveCtxWindow(run);
          const used = run.acc.lastInput > 0 ? run.acc.lastInput : estimateTokens(run.shadow);
          emitEvent(run, 'context.snapshot', {
            sessionId, messageId: assistantId,
            usedTokens: used,
            window,
            percent: window > 0 ? Math.min(1, used / window) : 0,
            messages: run.shadow.length,
            compacted: run.acc.roundsSinceCompact !== null,
            exhausted: run.acc.exhausted,
          });
        }

        // 无工具调用：正文收敛
        if (result.finishReason !== 'tool_calls' || result.toolCalls.length === 0) {
          toolOnlyStreak = 0;
          // ---- 空回复自愈（2026-11-29，plans/long-memory-v2-plan.md §9.3）----
          // 9826 近 24h 实测 9 例空回复：工具跑完模型直接停、不写正文，用户对着空气等。
          // 收敛分支正文为空且本轮动过工具 → 追加一轮「无工具强制续答」拿真回答；
          // length 截断不在此处理（下方 auto-continue 已有自己的空正文引导）。
          // 续答仍空才落兜底说明。仅在失败路径多花一次调用，正常路径零开销。
          let finalText = result.text;
          if (!String(result.text ?? '').trim() && totalToolCalls > 0 && result.finishReason !== 'length') {
            try {
              run.shadow.push({
                role: 'user',
                content: '（系统：工具已执行完毕，但上一条响应没有给用户任何正文。请立即直接用一段话向用户报告结果/结论/当前状态，不要再调用工具。）',
              });
              const heal = await engineTurn(run, { messages: run.shadow, tools: [], signal });
              finalText = String(heal?.text ?? '');
              if (finalText.trim()) {
                emitEvent(run, 'message.delta', { sessionId, messageId: assistantId, delta: finalText });
                emitEvent(run, 'message.continued', { sessionId, messageId: assistantId, attempt: 1, max: 1, reason: 'empty-text-heal' });
              }
            } catch { /* 自愈失败：走兜底说明 */ }
            if (!finalText.trim()) {
              finalText = '（本轮工具已执行完成，但 AI 未生成正文总结。输入「继续」可让我汇报结果。）';
              emitEvent(run, 'message.delta', { sessionId, messageId: assistantId, delta: finalText });
            }
          }
          finalAssistantText = finalText;
          run.shadow.push({ role: 'assistant', content: finalText });
          if (result.finishReason === 'length') {
            const reason = result.partialToolCalls > 0 ? 'tool-truncated' : (result.text.trim() ? 'text-truncated' : 'reasoning-exhausted');
            if (autoContinueLeft > 0) {
              autoContinueLeft -= 1;
              emitEvent(run, 'message.continued', { sessionId, messageId: assistantId, attempt: 3 - autoContinueLeft, max: 3, reason });
              // 截断的半截工具调用：给前端的流式占位卡补发 skipped 结果就地关闭，
              // 否则占位卡（连同冻结的半截预览）永远停在「执行中」
              for (const pc of (result.partialCalls ?? [])) {
                emitEvent(run, 'tool.result', { sessionId, messageId: assistantId, callId: pc.id, status: 'skipped', stderr: '该调用因输出上限被截断，已引导模型重新调用' });
              }
              if (reason === 'tool-truncated') {
                run.shadow.push({ role: 'user', content: `（系统：上一条响应在生成 ${result.partialToolCalls} 个工具调用时被单次输出上限截断，未执行。请重新调用所需工具；参数过长时请精简内容或分多次调用。）` });
              } else if (reason === 'reasoning-exhausted') {
                run.shadow.push({ role: 'user', content: '（系统：上一条响应把单次输出预算耗在思考上，没有产出正文。请直接给出结论，减少铺垫与重复论证。）' });
              }
              continue;
            }
            emitEvent(run, 'message.truncated', { sessionId, messageId: assistantId, reason: 'length', text: '回复因达到单次输出上限（max_tokens）被截断。发送「继续」可接续。' });
          }
          // goal 闭环：正文收敛前过目标门禁——/goal 目标仍 active 时注入验收提示词
          // 并 continue 续跑（goalGate 详见上方定义）；无目标/已 done/达上限则放行。
          if (signal.aborted) { emitRunDone(run, { interrupted: true }); return; }
          if (await goalGate()) continue;
          break;
        }

        // ---- 重复调用护栏（2026-11-27，针对 9826 实测「答案已收敛仍追加冗余工具调用」）----
        // 场景：模型同一条响应里既输出了完整正文、又附带了与本 run 已派发过的调用
        // 完全相同（名字+参数逐字一致）的 tool_calls（finish_reason=tool_calls）。
        // 旧逻辑只看 tool_calls 存在与否 → 执行冗余调用 → 进下一轮 → 模型再次
        // 「保险起见重跑一遍」→ 空转循环。收敛判据（两条同时满足才跳过）：
        //   1) 本轮全部调用都与已派发过的调用重复（有新调用则照常执行——
        //      「先说一句进度再继续」的合法 text+tool 模式不受影响）；
        //   2) 正文非空（把正文视为收敛信号；正文为空时不视为收敛，但也不再
        //      原样执行重复调用——以工具结果形式回一条 nudge，逼下一轮产出正文）。
        // 2026-12-09 时间窗化：重复判定加 repeatWindowMs 豁免——距上次派发 ≥ 该时长
        // 的「同参复用」视为合法（sleep→read 轮询等间隔监测），不再判重复跳过。
        const callKey = (c) => `${c.name}::${String(c.arguments ?? '')}`;
        // repeatable 工具豁免（2026-11-28）：sleep 等轮询原语的同参重复调用是设计内
        // 用法（chat_start/continue 异步结果的 sleep→read 轮询），护栏不把它当
        // 「已收敛」信号——实测曾把第 2 次 sleep(seconds:20) 判成重复而提前收敛。
        const repeatableTool = (name) => registry?.getTool?.(name)?.repeatable === true;
        const grRepeat = run.guardrail ?? GUARDRAIL_DEFAULTS;
        const repeatWindowMs = Number(grRepeat.repeatWindowMs ?? GUARDRAIL_DEFAULTS.repeatWindowMs);
        const nowMs = Date.now();
        // 判重复：签名已派发过，且时间窗未到（repeatWindowMs=0 时任何重复都判重复，
        // 回落旧行为；>0 时距上次派发 < repeatWindowMs 才算重复，超窗放行）。
        const isRepeat = (c) => {
          if (repeatableTool(c.name)) return false;
          const k = callKey(c);
          const last = dispatchedCalls.get(k);
          if (last === undefined) return false;
          if (repeatWindowMs <= 0) return true;
          return (nowMs - last) < repeatWindowMs;
        };
        const allRepeat = result.toolCalls.length > 0
          && result.toolCalls.every((c) => isRepeat(c));
        if (allRepeat) {
          const hasText = result.text.trim().length > 0;
          for (const call of result.toolCalls) {
            const callId = call.id || `call-${turn}-${totalToolCalls + 1}`;
            const display = summarizeCall(call);
            // assistant.tool_calls 已入 shadow（协议成对）：跳过的调用也要回一条
            // tool 结果（不同正文，避免与上一条混淆协议），并落一张「已跳过」卡。
            const skipNote = hasText
              ? '[runner 护栏：该调用与本 run 之前派发的调用完全重复，已跳过执行（本轮正文已含结论，视为收敛）。]'
              : '[runner 护栏：该调用与本 run 之前派发的调用完全重复，已跳过执行。请勿原样重试；若任务未完成，请换参数/换工具或直接给出正文结论。]';
            if (!streamedResults.has(callId)) emitEvent(run, 'tool.result', { sessionId, messageId: assistantId, callId, status: 'skipped', command: display, stdout: capText(skipNote) });
            run.shadow.push({ role: 'tool', content: skipNote, tool_call_id: call.id, name: call.name });
          }
          if (hasText) {
            toolOnlyStreak = 0;
            run.shadow.push({ role: 'assistant', content: result.text });
            // goal 闭环：护栏收敛点同样过目标门禁（与主收敛分支同口径）
            if (signal.aborted) { emitRunDone(run, { interrupted: true }); return; }
            if (await goalGate()) continue;
            break;
          }
          continue; // 空正文 + 全重复：不发正文（无 delta），直接下一轮（nudge 在 shadow 里）
        }
        for (const c of result.toolCalls) dispatchedCalls.set(callKey(c), Date.now());

        // assistant.tool_calls 入 shadow（协议成对）
        run.shadow.push({
          role: 'assistant',
          content: result.text,
          tool_calls: result.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })),
        });

        // 逐个执行：审批 → 工具直调 → 结果卡 + shadow
        // 性能（P2）：无依赖工具并行执行。分两类处理：
        //  - 「已执行」（agent 型引擎带回 result）与 noApproval 工具：互不依赖，
        //    Promise.all 并行跑，多工具延迟从累加变取最大；
        //  - 需审批的工具：逐个挂起（审批语义要求按序裁决），通过后立即执行。
        // 事件与 shadow 仍按 tool_calls 原始顺序落（收集后按序回放），协议成对不变。
        const prepared = result.toolCalls.map((call, i) => {
          totalToolCalls += 1;
          const callId = call.id || `call-${turn}-${totalToolCalls}`;
          const display = summarizeCall(call);
          // 引擎已在 turn 内实时发过这张卡（agent 型 CLI）：不再重复发，位置也保持
          // 引擎帧里的真实顺序。runner 自己执行的引擎（real-engine）没发过，照旧发。
          if (!streamedCards.has(callId)) {
            emitEvent(run, 'tool.card', { sessionId, messageId: assistantId, callId, name: call.name, command: display, argsJson: call.arguments });
          }
          const adapter = registry?.getTool?.(call.name);
          return {
            idx: i, call, callId, display, adapter,
            preExecuted: call.result !== undefined,
            freePass: call.result !== undefined || !!adapter?.noApproval,
            tooLarge: String(call.arguments ?? '').length > MAX_TOOL_ARGS_CHARS,
          };
        });

        // ---- 参数尺寸闸（2026-11-27 9826 事故护栏）----
        // 超限调用不执行、不进审批，按协议成对回错误反馈，引导模型改走「文件+路径」。
        for (const p of prepared.filter((x) => x.tooLarge)) {
          const kb = Math.round(String(p.call.arguments ?? '').length / 1024);
          const gateNote = `[runner 护栏：工具 ${p.call.name} 的参数体积 ${kb}KB 超过 ${Math.round(MAX_TOOL_ARGS_CHARS / 1024)}KB 上限，已拒绝执行。` +
            '严禁把 base64/长文本等大内容塞进工具参数（会卡死流式通道并烧光输出预算）。' +
            '大内容先用 files_write 或 bash 写入文件，再把文件路径作为参数调用工具。]';
          if (!streamedResults.has(p.callId)) {
            emitEvent(run, 'tool.result', { sessionId, messageId: assistantId, callId: p.callId, status: 'error', command: p.display, stderr: capText(gateNote) });
          }
          run.shadow.push({ role: 'tool', content: gateNote, tool_call_id: p.call.id, name: p.call.name });
        }

        // 并行段：已执行 + 免审批工具同时跑（各事件先收集，回放段按序落）
        const parallel = prepared.filter((p) => p.freePass && !p.tooLarge);
        const parallelResults = await Promise.all(parallel.map(async (p) => {
          const { call, callId, display } = p;
          if (p.preExecuted) {
            const okExec = call.success !== false;
            return {
              idx: p.idx, ok: okExec, denied: false, exitCode: undefined, durationMs: undefined,
              resultEvent: { sessionId, messageId: assistantId, callId, status: okExec ? 'done' : 'error', command: display, stdout: capText(String(call.result ?? '')) },
              feedback: okExec
                ? `[${call.name} 执行完成]\nSTDOUT:\n${capText(String(call.result ?? '') || '(空)')}`
                : `[工具执行失败] ${capText(String(call.result ?? ''))}`,
              hookInput: parseArgs(call.arguments), hookFire: false,
            };
          }
          const toolInput = parseArgs(call.arguments);
          fireHook('pre-tool-use', { sessionId, toolName: call.name, toolInput });
          const r = await execTool(run, call, signal);
          return {
            idx: p.idx, ok: r.ok, denied: !!r.denied, exitCode: r.exitCode, durationMs: r.durationMs,
            // exitCode/durationMs 必须进事件（此前丢失 → 免审批工具的卡片永远没有耗时）
            resultEvent: { sessionId, messageId: assistantId, callId, status: r.ok ? 'done' : 'error', command: display, stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode, durationMs: r.durationMs },
            feedback: r.ok ? r.stdout : `[工具失败] ${r.stderr}`,
            hookInput: toolInput, hookFire: true,
          };
        }));
        for (const pr of parallelResults) {
          const { call, callId } = prepared[pr.idx];
          if (pr.hookFire) fireHook('post-tool-use', { sessionId, toolName: call.name, toolInput: pr.hookInput, success: pr.ok });
          if (!streamedResults.has(pr.resultEvent.callId)) emitEvent(run, 'tool.result', pr.resultEvent);
          run.shadow.push({ role: 'tool', content: pr.feedback, tool_call_id: call.id, name: call.name });
        }
        if (signal.aborted) { emitRunDone(run, { interrupted: true }); return; }

        // 串行段：需审批的工具逐个挂起（先到先得；shadow 按调用顺序续接并行段之后）
        for (const p of prepared.filter((x) => !x.freePass && !x.tooLarge)) {
          const { call, callId, display } = p;
          const toolInput = parseArgs(call.arguments);
          fireHook('pre-tool-use', { sessionId, toolName: call.name, toolInput });
          // 插件级强制审批钩子（机制在 runner、策略在插件）：适配器可对特定形态的
          // 调用要求审批卡，且不被 yolo / 会话白名单豁免——agent-files 用它实现
          // 「git 仓库内的写一律审批」（安全闸门 2026-11-28）。
          const forcedApproval = typeof p.adapter?.needsApproval === 'function'
            ? (await p.adapter.needsApproval({ args: toolInput, run, call }) === true)
            : false;
          // 审批：confirm/allowlist 模式由服务端挂起；yolo 直接放行（与 agent-bash 裁决一致）。
          // 会话级白名单：always=按 approvalKey 前缀；trust=按工具名（run 内内存态）。
          const mode = readToolMode();
          const approvalKey = approvalKeyOf(call);
          const allowlisted = mode.allowPrefixes.some((pre) => approvalKey === pre || approvalKey.startsWith(`${pre} `))
            || (run.sessionAllow?.has(approvalKey) ?? false)
            || (run.sessionAllow?.has(`tool:${call.name}`) ?? false);
          const needApproval = forcedApproval
            || ((mode.mode === 'confirm' || (mode.mode === 'allowlist' && !allowlisted)) && !allowlisted);
          let verdict = 'ok';
          if (needApproval) verdict = await askApproval(run, call, display);
          if (signal.aborted) { emitRunDone(run, { interrupted: true }); return; }
          // 审批决策映射（对齐前端 decideApproval）：once=放行一次；always/trust=
          // 沉淀会话级白名单（后续同前缀/同工具免审批）；deny/timeout=拒绝。
          if (verdict === 'always' || verdict === 'trust') {
            const set = run.sessionAllow ?? (run.sessionAllow = new Set());
            set.add(verdict === 'always' ? approvalKey : `tool:${call.name}`);
          }
          const approved = verdict === 'ok' || verdict === 'once' || verdict === 'always' || verdict === 'trust';
          if (!approved) {
            emitEvent(run, 'tool.result', { sessionId, messageId: assistantId, callId, status: 'denied', command: display });
            const feedback = verdict === 'timeout'
              ? `[无人值守：该工具调用等待 ${APPROVAL_TIMEOUT_MS / 1000}s 无用户审批，已自动拒绝（并非用户否决本次操作）。请改用不需要危险权限的安全方式继续当前任务。不要停下等待用户回复，也不要原样重试同一被拒命令。]`
              : '[工具被用户拒绝执行。请尊重用户决定，改用其他方式或直接回答。]';
            run.shadow.push({ role: 'tool', content: feedback, tool_call_id: call.id, name: call.name });
            continue;
          }

          const r = await execTool(run, call, signal);
          fireHook('post-tool-use', { sessionId, toolName: call.name, toolInput, success: r.ok && (r.exitCode === undefined || r.exitCode === 0) });
          if (signal.aborted) { emitRunDone(run, { interrupted: true }); return; }
          const status = r.ok && (r.exitCode === undefined || r.exitCode === 0) ? 'done' : r.denied ? 'denied' : 'error';
          emitEvent(run, 'tool.result', {
            sessionId, messageId: assistantId, callId, status,
            command: display,
            stdout: capText(String(r.stdout ?? '')),
            stderr: capText(String(r.stderr ?? '')),
            exitCode: r.exitCode, durationMs: r.durationMs, truncated: r.truncated,
          });
          const okExec = r.ok && (r.exitCode === undefined || r.exitCode === 0);
          if (okExec) toolFailStreak.delete(call.name);
          else toolFailStreak.set(call.name, (toolFailStreak.get(call.name) ?? 0) + 1);
          const failN = toolFailStreak.get(call.name) ?? 0;
          const feedback = okExec
            ? `[${call.name} 执行完成${r.exitCode !== undefined ? ` exit=${r.exitCode}` : ''}${r.durationMs ? ` ${r.durationMs}ms` : ''}]\nSTDOUT:\n${capText(String(r.stdout ?? '') || '(空)')}\nSTDERR:\n${capText(String(r.stderr ?? '') || '(空)')}`
            : `[工具执行失败] ${r.stderr || r.stdout || 'unknown'}\nSTDERR:\n${capText(String(r.stderr ?? ''))}`;
          run.shadow.push({ role: 'tool', content: feedback, tool_call_id: call.id, name: call.name });
          if (!okExec && failN >= 4 && failN % 4 === 0) {
            run.shadow.push({
              role: 'user',
              content: `（系统：工具 ${call.name} 已连续失败 ${failN} 次。请停止重复同一调用，先分析失败原因（参数？权限？环境？），换一种实现路径，或直接向用户说明障碍与已验证的结论。）`,
            });
          }
        }
        toolOnlyStreak += 1;
        if (toolOnlyStreak > 0 && toolOnlyStreak % 12 === 0) {
          run.shadow.push({
            role: 'user',
            content: `（系统：你已经连续 ${toolOnlyStreak} 轮只调用工具、没有任何正文输出。如果任务已完成，请立即直接向用户报告结果并停止调用工具；如果确实还需要继续，请先用一句话说明当前进度再继续。不要用重复的 ping/echo 等空转调用保活。）`,
          });
          emitEvent(run, 'message.continued', { sessionId, messageId: assistantId, attempt: Math.floor(toolOnlyStreak / 12), max: 0, reason: 'tool-streak-nudge' });
        }
      }
      emitEvent(run, 'loop.done', { sessionId, messageId: assistantId, turns: turn });
      emitRunDone(run, { finishReason: 'stop' });
      syncTurnToSession(run, turn);
      // 会话结束反思（批次 C，plans/long-memory-v2-plan.md §9）：long-memory 插件的
      // 批量抽取（开关/冷却/守门都在插件内部）。fire-and-forget：绝不阻塞 run 收尾。
      try {
        const lmService = registry?.getService?.('long-memory');
        if (typeof lmService?.reflect === 'function' && finalAssistantText.trim()) {
          Promise.resolve(lmService.reflect({ userText: run.userPrompt, assistantText: finalAssistantText }, run.memoryScope ?? ''))
            .catch(() => { /* 反思失败静默 */ });
        }
      } catch { /* 反思不可用：跳过 */ }
      // 小屋角色回复收割兜底（v5，2026-12-04）：house 角色会话（house-*）的 run
      // 收敛后，若前端已断线（刷新/切走）没触发 /commit，house 侧自动收割拷回用户
      // 绑定会话（幂等：commit 重复调用 mergeMessages 同 id 合并不双写）。
      // fire-and-forget：绝不阻塞 run 收尾；house 未装/未注册 service 时静默跳过。
      try {
        const houseService = registry?.getService?.('house.runner');
        if (typeof houseService?.onRunDone === 'function' && String(run.sessionId).startsWith('house-')) {
          Promise.resolve(houseService.onRunDone({ sessionId: run.sessionId, assistantId }))
            .catch(() => { /* 收割失败静默：前端 commit 仍可能补 */ });
        }
      } catch { /* house 钩子失败静默 */ }
    } catch (err) {
      if (signal.aborted) {
        emitRunDone(run, { interrupted: true });
      } else {
        emitEvent(run, 'stream.error', { sessionId, messageId: assistantId, message: err instanceof Error ? err.message : String(err) });
      }
      syncTurnToSession(run, turn);
    } finally {
      finishRun(run);
    }
  }

  /**
   * 首轮 run 收敛后智能起名（2026-12-08，异步旁路 fire-and-forget）：
   * - 「首轮」判定：会话档 user≥1 且 assistant≤1（run 自身的 assistant 消息已在
   *   syncTurnToSession 落档；多轮对话 assistant>1 直接跳过，绝不重命名老会话）
   * - 标题守卫：当前标题 ∈ {'新会话', 截断占位名} 才允许覆盖——用户/AI 起的
   *   正式名绝不动；截断占位名（发消息瞬间前端 ensureAutoTitle 产生的 40 字截断）
   *   视为占位，可被更短的智能标题替换
   * - 用当前 run 的引擎 complete() 生成 4-12 字标题；超时/失败静默跳过
   * - **默认关闭**：kv（agent-runner/auto-title）enabled=true 才工作；
   *   配置 providerId/modelId 则用 real-engine resolveModel 解析专用模型，否则跟随会话模型
   */
  function maybeAutoTitle(run) {
    try {
      // 默认关闭：AI 经 auto_title_config 显式开启才工作（不主动配置就不开启）
      const cfg = normalizeAutoTitle(readKvSync('agent-runner', 'auto-title'));
      if (!cfg.enabled) return;
      const svc = chatStoreService();
      if (!svc?.readRecord || !run.engine?.complete || !run.model) return;
      const rec = svc.readRecord(run.sessionId);
      const session = rec?.session;
      if (!session) return;
      const msgs = Array.isArray(session.messages) ? session.messages : [];
      const userCount = msgs.filter((m) => m?.role === 'user').length;
      const assistantCount = msgs.filter((m) => m?.role === 'assistant').length;
      if (userCount < 1 || assistantCount > 1) return; // 非首轮（多轮对话不重命名）
      const userText = String(run.userPrompt ?? '').slice(0, 500);
      if (!userText.trim()) return;
      const placeholder = userText.replace(/\s+/g, ' ').trim().slice(0, 40);
      const allowedFrom = ['新会话', placeholder].filter(Boolean);
      const curTitle = String(session.title ?? '');
      if (!allowedFrom.includes(curTitle)) return; // 用户/AI 已正式命名：绝不动
      const assistantText = msgs.find((m) => m?.role === 'assistant');
      const aText = String(assistantText?.content ?? '').slice(0, 500);
      const system = '你是会话标题生成器。根据用户与助手的对话，输出一个 4 到 12 个字的简短标题：概括对话主题，不加句号标点，不加引号，不要「关于」「对话」这类套话，直接输出标题本身，不要任何解释。';
      const user = `用户：${userText}\n助手：${aText || '（无正文）'}\n请输出标题：`;
      // 模型选择：配置指定了 provider/model → 用 real-engine 适配器重新 resolveModel；
      // 否则跟随当前会话模型（run.model）。resolve 失败回落当前会话模型。
      let titleModel = run.model;
      if (cfg.providerId || cfg.modelId) {
        const realEngine = registry?.getEngine?.('real');
        const resolved = realEngine?.resolveModel?.({ providerId: cfg.providerId || undefined, modelId: cfg.modelId || undefined });
        if (resolved) titleModel = resolved;
      }
      if (!titleModel) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), AUTO_TITLE_TIMEOUT_MS);
      timer.unref?.();
      Promise.resolve(run.engine.complete({
        model: titleModel,
        system,
        user,
        maxTokens: 32,
        signal: controller.signal,
      })).then(async (r) => {
        clearTimeout(timer);
        const title = extractTitle(r?.text);
        if (!title || title === curTitle) return;
        // 服务端原子守卫：起名期间用户手动改名（title-changed）则放弃
        for (const from of allowedFrom) {
          const res = await svc.renameTitle(run.sessionId, title, { fromTitle: from });
          if (res?.ok) return;
        }
      }).catch(() => { clearTimeout(timer); /* 起名失败静默：保留现有标题 */ });
    } catch { /* 起名旁路任何异常都不影响编排收敛 */ }
  }

  function finishRun(run) {
    if (run.finished) return;
    run.finished = true;
    run.phase = 'done';
    if (run.heartbeatTimer) { clearInterval(run.heartbeatTimer); run.heartbeatTimer = null; }
    reportLoopState(run, 'done'); // 「执行中」徽标摘除（在 finished 置位后，不进 catch 路径）
    maybeAutoTitle(run); // 首轮结束智能起名（异步旁路，绝不阻塞收敛）
    fireHook('turn-end', { sessionId: run.sessionId });
    run.controller.abort(); // 兜底：中断残余上游流
    for (const [, a] of run.approvals) a.resolve?.('deny');
    run.approvals.clear();
    for (const [, i] of run.interactives) i.resolve?.(JSON.stringify({ __timeout: true }));
    run.interactives.clear();
    // 续写快照：保留 shadow + 引擎/模型/策略，供「继续」按钮在服务端接续（不重放旧轮次）
    if (run.shadow?.length) {
      const key = `${run.sessionId}::${run.assistantId}`;
      resumableRuns.delete(key);
      resumableRuns.set(key, {
        shadow: run.shadow, engine: run.engine, engineId: run.engineId, model: run.model,
        ctxWindow: run.ctxWindow, ctxPolicy: run.ctxPolicy, acc: run.acc,
        extraToolDefs: run.extraToolDefs, shellHint: run.shellHint,
        boundRootId: run.boundRootId, execCwd: run.execCwd, device: run.device,
        memoryScope: run.memoryScope ?? '',
      });
      while (resumableRuns.size > MAX_RESUMABLE_RUNS) {
        const oldest = resumableRuns.keys().next().value;
        if (oldest === undefined) break;
        resumableRuns.delete(oldest);
      }
    }
    runsBySession.delete(run.sessionId);
    runs.delete(run.id); // runs 表同步回收（否则并发上限被历史 run 占满 → TOO_MANY_RUNS）
    // 冲刷残余 delta 合批 + 关闭常开 fd（防止 fd 泄漏；事件日志已落盘供续传）
    flushFrames(run);
    if (run.logFd != null) { try { closeSync(run.logFd); } catch { /* */ } run.logFd = null; }
    audit({ op: 'run-done', runId: run.id, sessionId: run.sessionId, seq: run.seq });
    // 最终事件已全部落盘；SSE 订阅者发一帧 done-note 后由前端自行关闭
    for (const res of [...run.subs]) {
      try { res.write(`event: run-ended\ndata: ${JSON.stringify({ runId: run.id, sessionId: run.sessionId })}\n\n`); } catch { /* */ }
    }
    run.subs.clear();
    scheduleGc();
  }

  // ------------------------------------------------------------------
  // 服务端工具表（静态装配；与前端 describe 协议同形状）
  // ------------------------------------------------------------------
  /** 工具表：从通用注册表读所有已注册工具的 descriptor（runner 零工具知识）。
   *  MCP 动态工具由 ensureMcpTools 异步补入。 */
  function buildServerToolDefs(run) {
    const defs = registry?.listTools?.().map((t) => t.descriptor).filter(Boolean) ?? [];
    return defs;
  }


  /** start 时异步补入 MCP 聚合工具描述（有 server 配置才注入） */
  async function ensureMcpTools(run) {
    try {
      const r = await fsGet('/api/mcp/tools', run.controller.signal);
      const tools = Array.isArray(r.json?.tools) ? r.json.tools : [];
      for (const t of tools) {
        if (!t?.name) continue;
        run.extraToolDefs.push({
          type: 'function',
          function: { name: String(t.name), description: String(t.description ?? 'MCP tool'), parameters: t.parameters ?? { type: 'object', properties: {} } },
        });
      }
    } catch { /* MCP 不可用：无 MCP 工具继续 */ }
  }

  /**
   * 工作区解析（对齐前端 agent-loop 语义）：
   * - payload.workspaceId 命中已登记根 → bash cwd=该根路径，files 默认根跟随；
   * - 绑定失效 → 回落内建 workspace 并在 system prompt 说明；
   * - 未绑定 → 回落内建 workspace；
   * - 关联只读目录（linkedWorkspaceIds）进 system prompt 只读提示。
   * 同时解析 bash 语法提示（server config.shell）。
   */
  async function prepareWorkspace(run, body) {
    try {
      const rr = await fsGet('/api/fs/roots', run.controller.signal);
      const list = Array.isArray(rr.json?.roots) ? rr.json.roots : [];
      const boundId = String(body.workspaceId ?? '');
      const bound = boundId ? list.find((r) => r.id === boundId) : undefined;
      const builtin = list.find((r) => r.builtin);
      if (bound?.path) {
        run.boundRootId = bound.id;
        run.execCwd = bound.path;
        run.wsHint = `${bound.label ?? bound.id}（${bound.path}）`;
      } else {
        if (boundId) run.wsFallbackNote = `注意：会话绑定的工作区已失效（id=${boundId}），已回落默认工作区。`;
        if (builtin?.path) {
          run.boundRootId = builtin.id;
          run.execCwd = builtin.path;
          run.wsHint = builtin.path;
        }
      }
      // 只读可见范围：显式关联优先，否则其余已登记根（与前端 agent-loop 同口径）
      const linkedIds = Array.isArray(body.linkedWorkspaceIds) ? body.linkedWorkspaceIds.map(String) : [];
      const linkedSet = new Set(linkedIds);
      const readonly = linkedIds.length > 0
        ? list.filter((r) => linkedSet.has(r.id) && r.path !== run.execCwd)
        : list.filter((r) => !r.builtin && r.path !== run.execCwd);
      if (readonly.length > 0) {
        run.readonlyHint = linkedIds.length > 0
          ? ` 用户为本对话关联了这些只读目录（可浏览/读取，不可写、bash 不在其中执行）：${readonly.map((r) => `${r.label}（${r.path}）`).join('、')}。`
          : ` files 工具另可只读浏览这些已登记目录（bash 不可达、不可写入）：${readonly.map((r) => `${r.label}（${r.path}）`).join('、')}。`;
      }
    } catch { /* roots 不可用：保持默认（tool-exec 服务端仍会按白名单校验 cwd） */ }
    try {
      const cfg = readToolMode();
      run.shellHint = cfg.shell ?? undefined;
    } catch { /* 默认 bash 语法 */ }
  }

  /**
   * shadow 播种（对齐前端 agent-loop）：system（含 cwd/工具语义/日期）+ history
   * + skill 附录 + 时间提示 + prompt。skill 附录经 /api/skills/appendix（索引 +
   * AGENTS.md/CLAUDE.md 项目指令），不可用时静默跳过。
   */
  /**
   * shadow 播种（对齐前端 agent-loop）：system（含 cwd/工具语义/日期）+ history
   * + skill 附录 + 时间提示 + prompt。skill 附录经 /api/skills/appendix（索引 +
   * AGENTS.md/CLAUDE.md 项目指令），不可用时静默跳过。
   *
   * 提示词分层快照（AI 中枢面板）：每段 push 同时记录 {layer, chars, text}，
   * run 发起时落 kv `prompt-snapshot.<sessionId>`，GET /api/agent/prompt-preview
   * 可看到「这轮实际发了什么、每层是谁贡献的」。快照是纯旁路记录，失败不影响编排。
   */
  async function seedShadow(run, body, prompt) {
    const sysParts = [];
    const promptLayers = []; // { layer, chars, text } — 分层快照（纯记录，不进 shadow）
    const seg = (layer, text) => {
      sysParts.push(text);
      promptLayers.push({ layer, chars: text.length, text });
    };
    // 极简提示词模式（2026-12-10，本地小模型接入）：会话级开关 body.barePrompt
    // 为真时跳过全部内置 system 段与技能附录——只留用户自定义指令（若有）+ 历史 +
    // 本条消息。给 32K 上下文的本地小模型用：内置 13K+ 的系统提示词对 CPU 推理是
    // 致命负担（提示词处理 4 分钟起）。工具表仍照常下发（runner 侧 toolDefs 与
    // system 拼装无关）；关闭工具感知会让模型失去调用能力，属可接受的自担行为。
    const barePrompt = body?.barePrompt === true;
    run.barePrompt = barePrompt;
    if (barePrompt) {
      // 极简：仅保留用户自定义指令（若该会话配了），其余内置段全部跳过
      try {
        const spService = registry?.getService?.('system-prompt');
        const sp = spService?.get?.(run.sessionId);
        if (typeof sp === 'string' && sp.trim()) {
          seg('自定义指令', sp.trim());
        }
      } catch { /* 提示词服务不可用：极简模式无注入继续 */ }
      const shadow = [{ role: 'system', content: sysParts.join('') }];
      const prev = sessionShadows.get(run.sessionId);
      if (prev && Array.isArray(body.history) && body.history.length > 0) {
        shadow.push(...prev.slice(1));
      } else if (Array.isArray(body.history)) {
        for (const m of body.history) {
          shadow.push({ role: m.role, content: m.content });
        }
      }
      if (prompt) {
        const timeNote = '（系统提示：当前日期时间 ' + new Date().toLocaleString('zh-CN', { hour12: false }) + '，宿主本地时区。）';
        shadow.push({ role: 'user', content: timeNote });
        shadow.push({ role: 'user', content: prompt });
        run.timeNote = timeNote;
      }
      run.shadow = shadow;
      run.userPrompt = String(prompt ?? '');
      try {
        // 极简模式快照：一层说明，方便中枢面板看到当前生效的是极简提示词
        const snap = {
          sessionId: run.sessionId, runId: run.id, capturedAt: Date.now(),
          engineId: run.engineId ?? '', engineKind: run.engine?.kind ?? 'real',
          barePrompt: true,
          layers: [{ layer: '极简模式', chars: sysParts.join('').length, text: sysParts.join('') }],
          tools: [], toolCount: 0,
        };
        writeKvSync('agent-runner', 'prompt-snapshot.' + run.sessionId, snap);
      } catch { /* 快照失败不影响编排 */ }
      return;
    }

    seg('身份', '你是 polaris-lite 工作台里的 AI 助手，可以使用 bash 工具与 files 工具（浏览/读取文件，只读）。');
    // 日期只到「日」：精确时间由每轮伪 user 消息刷新（见下方 timeNote），system 段
    // 一天内保持稳定，避免每次 run 都打断上游 prompt 缓存前缀（时间字符串每秒都不同）。
    seg('日期', `当前日期：${new Date().toLocaleDateString('zh-CN')}（宿主本地时区；精确时间见每轮提示）。`);
    // 实例身份：同一台机器上跑着 5000/9825/9826 三个实例，数据目录各不相同。
    // 不写明的话 AI 只能靠端口猜测自己在哪里，容易把写入/查询指向别的实例。
    const instPort = String(process.env.PORT ?? '').trim();
    if (instPort) {
      const instRole = instPort === '5000' ? '开发' : instPort === '9825' ? '生产' : instPort === '9826' ? '钉住分析实例' : '未登记';
      seg('实例', `当前实例：http://127.0.0.1:${instPort}（${instRole}），数据目录 ${dataDir}。`);
    }
    if (run.device && run.device !== '编排服务端') seg('设备', `用户当前从「${run.device}」设备发起对话（手机端回复可更简短）。`);
    if (run.wsHint) seg('工作区', `bash 的 cwd 固定为：${run.wsHint}。`);
    if (run.wsFallbackNote) seg('工作区', run.wsFallbackNote);
    // 工具纪律按「宿主独占性」拆段：agent 型引擎（如 CodeBuddy CLI）自带
    // bash/文件读写，其 systemHint 会禁用宿主 bash/files/files_write——同屏保留
    // 宿主 bash/files 纪律会自相矛盾，所以这两段按引擎是否 agent 型条件拼装。
    seg('纪律-通用', '需要读写文件、跑脚本、查状态时优先用工具，不要凭空编造输出；命令要一次做完一件事；输出很长时先自己截取关键部分再回答。');
    const isAgentEngine = run.engine?.kind === 'agent';
    if (!isAgentEngine) {
      seg('纪律-bash/files',
        'bash 的读写只能发生在 cwd 内；需要浏览或读取 cwd 之外的文件时，用 files 工具的 roots/list/read（只读）。' +
        'files_write 工具可写/编辑工作区文件（write/edit/patch 三个动作）。');
    }
    seg('纪律-交互', 'interactive 工具可向用户发起结构化提问/表单/确认（question/form/confirm）；' +
      '当任务缺少用户的必要信息或需要用户拍板时，优先用 interactive 直接问，不要自行猜测用户偏好。');
    seg('纪律-面板/网页', 'render 工具可生成自包含 HTML 交互面板（小游戏/原型/图表/教具），在对话卡片与「预览」面板中运行；' +
      'HTML 必须自包含：内联 CSS/JS、不引 CDN、不 fetch、模型与贴图用 base64；改动旧面板传 basePreviewId。');
    if (!isAgentEngine) {
      seg('纪律-files路径', ' 用 files 工具读文件时：path 传相对工作区根的相对路径；要读其它项目目录（如仓库根）的文件，先调 roots 拿到对应根的 id，再用该 rootId+相对路径，不要把绝对路径当 path 传。');
    }
    // agent 型引擎（自带工具循环）的提示追加段由引擎适配器声明，runner 零引擎知识
    if (run.engine?.systemHint) seg('引擎提示', ` ${run.engine.systemHint}`);
    // 任务执行契约（P0，2026-12-08）：把「何时该汇报」前置到任务开始，替代纯事后
    // 空转 nudge。要求阶段性主动汇报，让 toolOnlyStreak 在 12 轮前就被正文清零。
    seg('任务契约', '\n\n【任务执行契约】长任务/多工具任务请遵守：\n- 每完成一个阶段（如：定位完代码、跑完验证、改完文件），用一两句话向用户汇报进展，再继续下一步；\n- 连续多轮只调用工具而不输出正文，会触发系统催办；不要等到被催才汇报；\n- 任务完成时明确给出结果摘要，不要用重复或空转的调用收尾；\n- 遇到阻塞（权限不足/信息缺失/需要用户决策）时，直接停下说明障碍并提问，不要反复重试。');
    // 用户自定义系统提示词（system-prompt 插件提供，经 service 表按 sessionId 取）：
    // 追加而非替换——内置段（实例身份/工具语义/环境纪律）必须保留在前，否则
    // 换工作区/多实例时 AI 失去环境感知。service 不存在（插件未装）时静默跳过。
    try {
      const spService = registry?.getService?.('system-prompt');
      const sp = spService?.get?.(run.sessionId);
      if (typeof sp === 'string' && sp.trim()) {
        seg('自定义指令', `\n\n以下是用户为本会话设定的自定义指令（优先级最高：与内置纪律冲突时以环境纪律为准，与其余默认行为冲突时以本段为准）：\n${sp.trim()}`);
      }
    } catch { /* 提示词服务不可用：无注入继续 */ }
    // 小屋角色人设（house 插件 service）：sessionId 形如 house-<cid> 时注入角色人设段。
    // 非 house 会话 service 返回 null，零影响普通对话。
    try {
      const hsService = registry?.getService?.('house.system-prompt');
      const hs = hsService?.get?.(run.sessionId);
      if (typeof hs === 'string' && hs.trim()) {
        seg('小屋角色', hs);
      }
    } catch { /* house 服务不可用：无注入继续 */ }
    // 长期记忆（long-memory 插件提供，经 service 表取全局注入段）：
    // 排在自定义指令之后（顺序：内置纪律 → 用户指令 → 记忆段）。开关关闭/无记忆
    // 时 service 返回 null，静默跳过——插件未装/禁用均无感知，与 system-prompt 同款。
    // prompt 作 hint 传入（v2.1 auto-recall）：插件按本轮消息关键词扫描相关条目附注入。
    try {
      const lmService = registry?.getService?.('long-memory');
      // memoryScope（2026-11-30 桌宠独享记忆）：缺省/空=全局库（零回归）；
      // 'pet.<id>'=独享分库；'__off__'=隔离（service 返回 null，不注入）。
      const lm = lmService?.get?.(prompt, run.memoryScope ?? '');
      if (typeof lm === 'string' && lm.trim()) {
        seg('长期记忆', `\n\n${lm.trim()}`);
      }
    } catch { /* 记忆服务不可用：无注入继续 */ }
    // 会话目标（/goal，2026-12-09 goal 闭环 P1）：chat-commands 前端旁听把
    // goal.<sessionId> 落 kv（{text,status,at}）。此处 active 目标注入系统提示词，
    // 让 AI 每轮背着目标干活——此前 kv 写完没人读，/goal 纯便签（用户实锤反馈）。
    // 注入契约参照 Codex Goal 模式：不许缩水目标、完成需硬证据、达成即调 session_goal(done)。
    try {
      const goal = readKvSync('chat-commands', `goal.${run.sessionId}`);
      if (goal && typeof goal.text === 'string' && goal.text.trim() && goal.status === 'active') {
        const raw = goal.optimized !== true;
        seg('会话目标', `\n\n【会话目标】本会话登记了未完成目标（用户以 /goal 登记，最高优先级任务）：
${goal.text.trim().slice(0, 400)}
执行契约：
- 一切工作围绕该目标推进；严禁擅自缩小、改写或降低验收标准；
- 判定目标达成必须有确凿证据（工具返回的验证结果、测试通过等），不许凭感觉结项；
- 目标全面达成时，必须调用 session_goal 工具（action=done）主动收尾；
- 目标确实无法推进（如需用户决策）时，明确说明阻塞点，不空转。${raw ? `
目标优化（当前目标为用户原话直存，未优化）：
- 本轮回复开头先输出优化稿：补验收标准（什么算完成）、拆 3-5 个关键步骤、有歧义处列出你的默认选择；
- 优化稿必须完整保留用户原始意图，只做具体化，不得缩水或加戏；
- 紧接着调用 session_goal（action=set，text=优化稿全文）回写落库，然后立即按优化稿开始实施——不等用户答复，用户未回复=默认采用优化稿；
- 已在实施中途的后续轮次若目标仍未优化，同样按此处理，不中断任务。` : ''}`);
      }
    } catch { /* goal 读取失败：不注入，零影响 */ }
    const shadow = [{ role: 'system', content: sysParts.join('') }];
    // 多轮会话 shadow 延续：同会话上一 run 的 shadow 仍在（服务端常驻），优先续用——
    // 它包含完整工具调用过程（前端 history 只有可见文本，工具结果会丢）。
    // system prompt 每轮重建（日期/工作区可能变化），history 段从旧 shadow 尾部续。
    const prev = sessionShadows.get(run.sessionId);
    if (prev && Array.isArray(body.history) && body.history.length > 0) {
      // 以最后一条 user 消息为界：旧 shadow 中该消息之前的部分与前端可见历史对齐，
      // 直接整段续用（含 tool_calls/tool 结果），之后追加本条 prompt。
      shadow.push(...prev.slice(1));
    } else if (Array.isArray(body.history)) {
      for (const m of body.history) {
        shadow.push({ role: m.role, content: m.content });
      }
    }
    // skill 附录（技能索引 + 项目指令 AGENTS.md/CLAUDE.md）
    try {
      const r = await fsGet('/api/skills/appendix', run.controller.signal);
      const text = String(r.json?.text ?? '');
      if (text) {
        shadow[0].content += '\n\n' + text;
        seg('技能附录', `\n\n${text}`);
      }
    } catch { /* 附录不可用：无附录继续 */ }
    if (prompt) {
      const timeNote = `（系统提示：当前日期时间 ${new Date().toLocaleString('zh-CN', { hour12: false })}，宿主本地时区。）`;
      shadow.push({ role: 'user', content: timeNote });
      shadow.push({ role: 'user', content: prompt });
      run.timeNote = timeNote; // 快照用（system 段只留日期，精确时间在这条伪 user 里）
    }
    run.shadow = shadow;
    run.userPrompt = String(prompt ?? ''); // 留给会话结束反思（long-memory service.reflect）
    // 提示词分层快照（纯旁路，失败不影响编排）：system 全文 + 每层来源 + 工具表 + 参数
    try {
      const snap = {
        sessionId: run.sessionId,
        runId: run.id,
        capturedAt: Date.now(),
        engineId: run.engineId ?? '',
        engineKind: run.engine?.kind ?? 'real',
        // run.model 是引擎 resolveModel 的产物（{provider, activeModel} 对象或字符串）：
        // 快照序列化成展示串，防面板把对象当 React 子节点渲染（error #31 实锤）
        model: typeof run.model === 'string' ? run.model : [run.model?.provider, run.model?.activeModel].filter(Boolean).join('/'),
        ctxWindow: resolveCtxWindow(run),
        device: run.device ?? '',
        workspace: run.wsHint ?? '',
        guardrail: { ...run.guardrail },
        systemChars: shadow[0].content.length,
        layers: promptLayers,
        tools: (run.toolDefs ?? []).map((t) => ({
          name: t?.function?.name ?? '',
          chars: String(t?.function?.description ?? '').length,
          description: String(t?.function?.description ?? '').slice(0, 600),
        })),
        toolCount: (run.toolDefs ?? []).length,
        hasAttachments: Array.isArray(body?.attachments) && body.attachments.length > 0,
        timeNote: run.timeNote ?? '',
      };
      run.promptSnapshot = snap;
      writeKvSync('agent-runner', `prompt-snapshot.${run.sessionId}`, snap);
    } catch { /* 快照失败不影响编排 */ }
    // 留档供下一 run 延续（同会话 shadow 跨 run 不断档）；LRU 上限防常驻泄漏
    sessionShadows.delete(run.sessionId);
    sessionShadows.set(run.sessionId, shadow);
    while (sessionShadows.size > MAX_SESSION_SHADOWS) {
      const oldest = sessionShadows.keys().next().value;
      if (oldest === undefined) break;
      sessionShadows.delete(oldest);
    }
  }

  // ------------------------------------------------------------------
  // 工具模式（读 agent-bash 的 tool-exec.json；confirm/allowlist/yolo 裁决同源）
  // ------------------------------------------------------------------
  function readToolMode() {
    try {
      const file = resolve(dataDir, 'tool-exec.json');
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        const mode = ['confirm', 'allowlist', 'yolo'].includes(raw.mode) ? raw.mode : 'confirm';
        const allowPrefixes = Array.isArray(raw.allowPrefixes) ? raw.allowPrefixes.filter((p) => typeof p === 'string') : [];
        return { mode, allowPrefixes, enabled: raw.enabled !== false };
      }
    } catch { /* 回落默认 */ }
    return { mode: 'confirm', allowPrefixes: [], enabled: true };
  }

  /** 工具卡单行摘要 + 审批白名单键：复用 @shared 通用规则（按工具名+参数推导，零硬编码）。 */
  function summarizeCall(call) {
    return summarizeToolCall(call.name, call.arguments ?? '{}').display;
  }
  function approvalKeyOf(call) {
    return summarizeToolCall(call.name, call.arguments ?? '{}').approvalKey;
  }


  // ------------------------------------------------------------------
  // GC：过期 run 日志清理（懒触发）
  // ------------------------------------------------------------------
  let gcTimer = null;
  function scheduleGc() {
    if (gcTimer) return;
    gcTimer = setTimeout(() => {
      gcTimer = null;
      try {
        if (!existsSync(runsDir)) return;
        const now = Date.now();
        for (const name of readdirSync(runsDir)) {
          const file = join(runsDir, name);
          try {
            const st = statSync(file);
            if (now - st.mtimeMs > RUN_LOG_TTL_MS) rmSync(file);
          } catch { /* 忽略 */ }
        }
      } catch { /* GC 失败不影响业务 */ }
    }, 60_000);
    if (typeof gcTimer.unref === 'function') gcTimer.unref();
  }

  // ------------------------------------------------------------------
  // HTTP 端点
  // ------------------------------------------------------------------
  function send(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  async function readBody(req, limit = 8 * 1024 * 1024) {
    let b = '';
    for await (const c of req) {
      b += c;
      if (b.length > limit) throw new Error('payload too large');
    }
    return b;
  }

  // /start 与兜底落盘端点带附件 base64：客户端单图上限 20MB（base64 后 ~27MB），
  // 默认 8MB 会把「大图 + 编排」整轮拒发——chat-lite 静默回落直连，附件全部丢失
  // （2026-11-29 事故根因，实测 9MB body 即 400）。32MB 覆盖单图上限 + JSON 开销。
  const START_BODY_LIMIT = 32 * 1024 * 1024;

  return async function agentRunner(req, res, next) {
    const [pathname] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/agent/')) return next?.();

    // 登录门禁：会话 cookie 或 Polaris Link Bearer/Ticket（W3-X6 活会话跨端观看与审批）
    const linkAuth = options.registry?.getService?.('polaris-link')?.verifyRequest?.(req, 'sse');
    const session = getSession?.(req);
    if (!session && !linkAuth) return send(res, 401, { error: 'unauthorized', code: 'SESSION_REQUIRED' });

    // ---- POST /api/agent/attachments/persist：直连兜底落盘（chat-lite 回落通道专用） ----
    // runner 拒发（体超限/并发满/暂不可达）时，前端在回落直连前把附件落盘收件箱，
    // 保证「至少保存到临时文件」不依赖通道。幂等性靠随机后缀（不重跑 /start 就不会重复）。
    // 注意：排在 hardOff 之前——PLITE_AGENT_RUNNER=0 只是关编排，不该关掉兜底落盘。
    if (pathname === '/api/agent/attachments/persist' && req.method === 'POST') {
      let body;
      try { body = JSON.parse((await readBody(req, START_BODY_LIMIT)) || '{}'); }
      catch (e) {
        audit({ op: 'attachments-persist-reject', reason: String(e?.message ?? e).slice(0, 60) });
        return send(res, 400, { error: 'bad json or payload too large', code: 'BAD_REQUEST' });
      }
      const files = saveAttachmentsToInbox(String(body.sessionId ?? ''), body?.attachments);
      audit({ op: 'attachments-persist', sessionId: String(body.sessionId ?? ''), count: files.length, channel: 'fallback' });
      return send(res, 200, { ok: true, files });
    }

    if (hardOff) return send(res, 403, { error: 'agent runner disabled (PLITE_AGENT_RUNNER=0)', code: 'RUNNER_DISABLED' });

    // ---- POST /api/agent/start：发起/续跑编排 ----
    if (pathname === '/api/agent/start' && req.method === 'POST') {
      let body;
      try { body = JSON.parse((await readBody(req, START_BODY_LIMIT)) || '{}'); }
      catch (e) {
        // 拒发留痕（2026-11-29 事故排查死角：拒发不进任何日志，只能靠客户端行为反推）
        audit({ op: 'start-reject', reason: String(e?.message ?? e).slice(0, 60), code: 'BAD_REQUEST' });
        return send(res, 400, { error: 'bad json', code: 'BAD_REQUEST' });
      }
      const sessionId = String(body.sessionId ?? '');
      if (!ID_RE.test(sessionId)) return send(res, 400, { error: 'sessionId invalid', code: 'BAD_REQUEST' });
      const assistantId = String(body.messageId ?? `m-${Date.now().toString(36)}`);
      const prompt = String(body.prompt ?? '');
      // 同会话单飞：已有 run 直接返回（前端重复触发/多端同时发起都收敛到同一次执行）
      const existing = runsBySession.get(sessionId);
      if (existing && !existing.finished) {
        return send(res, 200, { ok: true, runId: existing.id, existing: true, phase: existing.phase });
      }
      if (runs.size >= MAX_CONCURRENT_RUNS) {
        return send(res, 429, { error: 'too many concurrent runs', code: 'TOO_MANY_RUNS' });
      }
      // 引擎按 engineId 从通用注册表查适配器；缺省走 manifest 标 default 的引擎。
      // runner 不认识任何具体引擎 id / 厂商——只调用适配器的 resolveModel/runTurn/complete。
      const engineId = String(body.engineId ?? '') || registry?.defaultEngineId?.() || '';
      const engine = engineId ? registry?.getEngine?.(engineId) : null;
      if (!engine) {
        return send(res, 400, { error: `AI 引擎 ${engineId || '(未指定)'} 未注册服务端适配器`, code: 'ENGINE_NOT_FOUND' });
      }
        // option 是「自带目录引擎」的模型选择（如 CLI 模型）——平台只搬运，引擎自行解释
        const model = engine.resolveModel?.({ providerId: body.providerId, modelId: body.modelId, option: body.option }) ?? null;
        // 会话级思考档位：合法值透传给引擎 runTurn（off/minimal/low/medium/high）；
        // 缺省或非法值一律空串=跟随模型能力表默认，防止脏值打到上游被拒。
        const thinking = ['off', 'minimal', 'low', 'medium', 'high'].includes(body.thinking) ? body.thinking : '';
        const runId = `r-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
      const run = {
        id: runId,
        sessionId,
        assistantId,
        // 发起端设备名（「执行中」徽标 hover 展示「xx 发起 · 已执行 Ns」用）
        device: String(body.device ?? '编排服务端').slice(0, 40),
        // 记忆作用域（2026-11-30 桌宠独享记忆）：''=全局库 / 'pet.<id>'=独享 / '__off__'=隔离。
        // 前端 startRunnerRun 从会话 memoryScope 透传；缺省空串=主对话零回归。
        memoryScope: String(body.memoryScope ?? '').slice(0, 64),
        phase: 'running',
        startedAt: Date.now(),
        seq: 0,
        buffer: [],
        syncedSeq: 0,
        logFd: null,
        logSize: 0,
        pendingFrames: [],
        frameTimer: null,
        subs: new Set(),
        doneEmitted: false,
        approvals: new Map(),
        interactives: new Map(),
        controller: new AbortController(),
        shadow: [],
        finished: false,
        extraToolDefs: [],
        engine,
        engineId,
        model,
        thinking,
        execCwd: body.execCwd,
        boundRootId: body.rootId,
        shellHint: body.shellHint,
        // 上下文压缩状态（spec §5.2）：真实 usage 优先、字符估算兜底；会话级策略
        // autoCompact/threshold/keepRecent 由 start payload 透传（缺省对齐前端默认）。
        acc: new UsageAccumulator(),
        ctxWindow: 0,
        ctxPolicy: {
          autoCompact: body.ctxPolicy?.autoCompact !== false,
          threshold: Number(body.ctxPolicy?.threshold) || 0.75,
          keepRecent: Number(body.ctxPolicy?.keepRecent) || 6,
        },
        compacting: false,
        // 循环护栏：run 发起时快照（GET/POST /api/agent/guardrail 可改；进行中 run 不受影响）
        guardrail: readGuardrail(),
      };
      if (!run.model) {
        return send(res, 400, { error: 'no usable model provider (missing key?)', code: 'NO_PROVIDER' });
      }
      runs.set(runId, run);
      runsBySession.set(sessionId, run);
      // 异步执行（不等完成；HTTP 立即返回 runId）。
      // 工作区解析 + system prompt + skill 附录都在异步段做（需要 await roots/appendix）。
      ensureMcpTools(run)
        .then(() => prepareWorkspace(run, body))
        .then(async () => {
          // agent 型引擎（kind:'agent'，自带工具循环）不注入宿主工具表——
          // 适配器的 systemHint 已声明工具语义，喂宿主工具定义只会诱导模型调用不存在的工具
          run.toolDefs = run.engine?.kind === 'agent' ? [] : [...buildServerToolDefs(run), ...run.extraToolDefs];
          // P1 附件收件箱：落盘 + 附件说明并入 prompt（AI 拿绝对路径用工具读）
          const attNote = persistAttachments(run, body?.attachments);
          const NL = String.fromCharCode(10);
          const promptWithAtt = attNote ? (prompt ? prompt + NL + NL + attNote : attNote) : prompt;
          await seedShadow(run, body, promptWithAtt);
          // 用户消息即刻落服务端会话档（幂等）：发起端随后被杀也不丢这条对话
          syncUserMessage(run, prompt, body?.createdAt, body?.userId, body?.attachments);
          await runLoop(run);
        })
        .catch((e) => {
          audit({ op: 'run-fatal', runId, error: String(e?.message ?? e) });
          emitEvent(run, 'stream.error', { sessionId, messageId: assistantId, message: String(e?.message ?? e).slice(0, 300) });
          syncTurnToSession(run, 0); // 致命错误同样落档（否则刷新后只剩一条用户消息）
          finishRun(run);
        });
      return send(res, 200, { ok: true, runId, existing: false });
    }

    // ---- POST /api/agent/resume：截断「继续」——服务端接续上一 run 的 shadow ----
    if (pathname === '/api/agent/resume' && req.method === 'POST') {
      let body;
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 400, { error: 'bad json', code: 'BAD_REQUEST' }); }
      const sessionId = String(body.sessionId ?? '');
      const assistantId = String(body.messageId ?? '');
      const snap = resumableRuns.get(`${sessionId}::${assistantId}`);
      if (!snap || !snap.engine) return send(res, 404, { error: '无可续写的 run（已过期或未完成）', code: 'RESUME_NOT_FOUND' });
      const existing = runsBySession.get(sessionId);
      if (existing && !existing.finished) return send(res, 200, { ok: true, runId: existing.id, existing: true });
      if (runs.size >= MAX_CONCURRENT_RUNS) return send(res, 429, { error: 'too many concurrent runs', code: 'TOO_MANY_RUNS' });
      resumableRuns.delete(`${sessionId}::${assistantId}`);
      const runId = `r-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
      const run = {
        id: runId, sessionId, assistantId, device: snap.device ?? '编排服务端', phase: 'running', startedAt: Date.now(),
        seq: 0, buffer: [], syncedSeq: 0, logFd: null, logSize: 0, pendingFrames: [], frameTimer: null,
        subs: new Set(), doneEmitted: false, approvals: new Map(), interactives: new Map(), controller: new AbortController(),
        finished: false, extraToolDefs: snap.extraToolDefs ?? [], engine: snap.engine, engineId: snap.engineId,
        model: snap.model, execCwd: snap.execCwd, boundRootId: snap.boundRootId, shellHint: snap.shellHint,
        acc: snap.acc ?? new UsageAccumulator(), ctxWindow: snap.ctxWindow ?? 0, ctxPolicy: snap.ctxPolicy ?? { autoCompact: true, threshold: 0.75, keepRecent: 6 },
        shadow: [...snap.shadow], compacting: false,
        guardrail: readGuardrail(), memoryScope: snap.memoryScope ?? '',
      };
      // 半截 prefill：shadow 尾是 assistant 半截，续写时下方 runLoop 会自然接续；
      // 追加续写提示（对齐前端 resume 不带 prompt 的语义：直接续，不注入用户问句）。
      runs.set(runId, run);
      runsBySession.set(sessionId, run);
      void runLoop(run).catch((e) => {
        audit({ op: 'resume-fatal', runId, error: String(e?.message ?? e) });
        emitEvent(run, 'stream.error', { sessionId, messageId: assistantId, message: String(e?.message ?? e).slice(0, 300) });
        syncTurnToSession(run, 0);
        finishRun(run);
      });
      return send(res, 200, { ok: true, runId, existing: false });
    }

    // ---- GET /api/agent/events?sessionId=&runId=&lastEventId=：SSE 订阅 ----
    if (pathname === '/api/agent/events' && req.method === 'GET') {
      const url = new URL(req.url, 'http://x');
      const sessionId = url.searchParams.get('sessionId') ?? '';
      const runId = url.searchParams.get('runId') ?? '';
      // 原生 Last-Event-Id 头优先（EventSource 重连自动带），query 仅作兜底；
      // 服务端从当前 seq 决定续传点，不再由前端固化 query 游标导致全量重放。
      const headerSeq = Number(req.headers['last-event-id'] ?? 0) || 0;
      const querySeq = Number(url.searchParams.get('lastEventId') ?? 0) || 0;
      const lastEventId = Math.max(headerSeq, querySeq);
      const run = (runId && runs.get(runId)) || (sessionId && runsBySession.get(sessionId)) || null;
      if (!run) return send(res, 404, { error: 'run not found (already finished?)', code: 'RUN_NOT_FOUND' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
      // 快照优先：握手先发一帧当前完整视图（已落档段归约的 blocks + 待审批/待交互
      // 清单），客户端整包替换后只需补发增量——消除弱网重连时的长重放。
      // 快照 seq 用 run.seq；随后 eventsForReplay(run, run.seq) 只补构造期间的新
      // 事件，不重不漏。构造异常跳过快照帧，退回纯重放（行为与改造前一致）。
      try {
        const payload = buildRunSnapshot(run);
        writeFrame(res, `id: ${run.seq}\nevent: snapshot\ndata: ${JSON.stringify({ seq: run.seq, kind: 'session.snapshot', at: Date.now(), payload })}\n\n`);
      } catch (e) {
        audit({ op: 'snapshot-fail', runId: run.id, error: String(e?.message ?? e) });
      }
      // 续传：先补发 lastEventId 之后的历史事件（活跃 run 从内存 buffer 取，省去整文件读）
      for (const ev of eventsForReplay(run, lastEventId)) {
        writeFrame(res, `id: ${ev.seq}\nevent: agent\ndata: ${JSON.stringify(ev)}\n\n`);
      }
      if (run.finished) {
        writeFrame(res, `event: run-ended\ndata: ${JSON.stringify({ runId: run.id, sessionId: run.sessionId })}\n\n`);
        return res.end();
      }
      run.subs.add(res);
      const ping = setInterval(() => {
        writeFrame(res, `event: ping\ndata: ${JSON.stringify({ at: Date.now(), seq: run.seq })}\n\n`);
      }, SSE_PING_MS);
      req.on('close', () => {
        clearInterval(ping);
        run.subs.delete(res);
      });
      return;
    }

    // ---- POST /api/agent/approve：审批回填（先到先得） ----
    if (pathname === '/api/agent/approve' && req.method === 'POST') {
      let body;
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 400, { error: 'bad json', code: 'BAD_REQUEST' }); }
      const runId = String(body.runId ?? '');
      const callId = String(body.callId ?? '');
      const decision = ['once', 'always', 'trust', 'deny'].includes(body.decision) ? body.decision : 'deny';
      const run = runs.get(runId);
      const pending = run?.approvals.get(callId);
      if (!run || !pending) return send(res, 404, { error: 'approval not found (resolved or expired)', code: 'APPROVAL_NOT_FOUND' });
      run.approvals.delete(callId);
      emitEvent(run, 'tool.approval.resolved', { sessionId: run.sessionId, messageId: run.assistantId, callId, decision, autoRejected: false });
      pending.resolve(decision);
      audit({ op: 'approve', runId, callId, decision, user: session?.user?.name });
      return send(res, 200, { ok: true });
    }

    // ---- POST /api/agent/interactive：交互卡作答回填 ----
    if (pathname === '/api/agent/interactive' && req.method === 'POST') {
      let body;
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 400, { error: 'bad json', code: 'BAD_REQUEST' }); }
      const runId = String(body.runId ?? '');
      const callId = String(body.callId ?? '');
      const run = runs.get(runId);
      const pending = run?.interactives.get(callId);
      if (!run || !pending) return send(res, 404, { error: 'interactive not found', code: 'INTERACTIVE_NOT_FOUND' });
      run.interactives.delete(callId);
      const answer = body.answer ?? { __skipped: true };
      pending.resolve(JSON.stringify(answer));
      // resolved 事件带回作答内容：本端/他端卡片收敛时才有回显数据（否则「已提交 · {}」空白）
      emitEvent(run, 'interactive.resolved', { sessionId: run.sessionId, messageId: run.assistantId, callId, answer });
      return send(res, 200, { ok: true });
    }

    // ---- POST /api/agent/interrupt：中断 run（abort 上游流 + 挂起审批 deny 收敛） ----
    if (pathname === '/api/agent/interrupt' && req.method === 'POST') {
      let body;
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 400, { error: 'bad json', code: 'BAD_REQUEST' }); }
      const runId = String(body.runId ?? '');
      const sessionId = String(body.sessionId ?? '');
      const run = (runId && runs.get(runId)) || (sessionId && runsBySession.get(sessionId)) || null;
      if (!run) return send(res, 404, { error: 'run not found', code: 'RUN_NOT_FOUND' });
      audit({ op: 'interrupt', runId: run.id, sessionId: run.sessionId, user: session?.user?.name });
      emitRunDone(run, { interrupted: true });
      finishRun(run);
      return send(res, 200, { ok: true });
    }

    // ---- GET /api/agent/state?sessionId=：run 状态查询（刷新后 UI 对账） ----
    if (pathname === '/api/agent/state' && req.method === 'GET') {
      const url = new URL(req.url, 'http://x');
      const sessionId = url.searchParams.get('sessionId') ?? '';
      const run = runsBySession.get(sessionId) ?? null;
      if (!run) return send(res, 200, { ok: true, running: false });
      return send(res, 200, {
        ok: true,
        running: !run.finished,
        runId: run.id,
        phase: run.phase,
        startedAt: run.startedAt,
        seq: run.seq,
        // 已落进 chat-store 的事件游标：重开页面时从这之后放，避免把已落档的
        // 正文块再追加一遍（工具卡按 callId 幂等，正文不幂等）。
        syncedSeq: run.syncedSeq ?? 0,
        assistantId: run.assistantId,
      });
    }

    // ---- GET /api/agent/guardrail：循环护栏配置（会话设置面板「执行」分区读写） ----
    if (pathname === '/api/agent/guardrail' && req.method === 'GET') {
      if (!kvService()) return send(res, 503, { error: 'kv-store 未注册，护栏配置不可用', code: 'KV_UNAVAILABLE' });
      const cfg = readGuardrail();
      return send(res, 200, { ok: true, ...cfg, defaults: { ...GUARDRAIL_DEFAULTS } });
    }

    // ---- GET /api/agent/prompt-preview?sessionId=：最近一次 run 的提示词分层快照 ----
    //    AI 中枢面板消费：看「这轮实际发了什么」——system 分层全文 + 工具表 + 参数。
    //    快照由 seedShadow 落 kv（每会话一份，最新 run 覆盖写）。
    if (pathname === '/api/agent/prompt-preview' && req.method === 'GET') {
      const qSessionId = new URL(req.url, 'http://localhost').searchParams.get('sessionId') ?? '';
      if (!qSessionId || !/^[A-Za-z0-9_-]{1,64}$/.test(qSessionId)) {
        return send(res, 400, { error: 'sessionId required (^[A-Za-z0-9_-]{1,64}$)', code: 'BAD_REQUEST' });
      }
      if (!kvService()) return send(res, 503, { error: 'kv-store 未注册，快照不可用', code: 'KV_UNAVAILABLE' });
      const snap = readKvSync('agent-runner', `prompt-snapshot.${qSessionId}`);
      if (!snap) return send(res, 404, { error: 'no snapshot yet — send a message in that session first', code: 'NO_SNAPSHOT' });
      return send(res, 200, { ok: true, snapshot: snap });
    }

    // ---- POST /api/agent/guardrail：保存循环护栏配置（kv 持久化；新 run 生效） ----
    if (pathname === '/api/agent/guardrail' && req.method === 'POST') {
      if (!kvService()) return send(res, 503, { error: 'kv-store 未注册，护栏配置不可用', code: 'KV_UNAVAILABLE' });
      let body;
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return send(res, 400, { error: 'bad json', code: 'BAD_REQUEST' }); }
      const next = normalizeGuardrail({ enabled: body.enabled, maxTurns: body.maxTurns, maxToolCalls: body.maxToolCalls, repeatWindowMs: body.repeatWindowMs });
      writeKvSync('agent-runner', 'guardrail', next);
      // 回读确认（写失败/坏值不静默）：返回实际持久化的值
      const saved = readGuardrail();
      return send(res, 200, { ok: true, ...saved, defaults: { ...GUARDRAIL_DEFAULTS } });
    }

    return send(res, 404, { error: 'not found' });
  };
}
