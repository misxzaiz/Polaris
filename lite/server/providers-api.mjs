/**
 * 供应商配置 API（服务端权威 + 明文 key 不出服务端）。
 *
 * 全部路由要求宿主登录会话（HttpOnly cookie）；未登录一律 401。
 *
 * 2026-11-21 探测半边迁移（host-slimming-report §2.4/§7.3）：test/probe/note-probe
 * 与 models.dev 目录已迁至 plugins/model-admin/server.mjs（探测是业务,与
 * model-admin/detect.ts 同一件事的两半）。本文件只留 CRUD/密钥保管平台能力。写回仍走本模块注入的 store.updateModels(权威在宿主,不双头)。
 */
import { readJson, sendJson, sendError, HttpError, BODY_LIMIT_SMALL } from './http-util.mjs';
import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function createProvidersApi({ store, policy, getSession }) {

  const requireSession = (req) => {
    const s = getSession?.(req);
    if (!s) throw new HttpError(401, 'SESSION_REQUIRED', '未登录');
    return s;
  };

  /** 敏感操作审计（reveal-key 等）：一行一条 JSON，落在数据目录，损坏不影响主流程 */
  const audit = (entry) => {
    try {
      appendFileSync(join(dirname(store.file), 'providers-audit.jsonl'), `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
    } catch { /* 审计失败不阻塞主操作 */ }
  };

  const requireProvider = (id) => {
    const p = store.get(String(id ?? ''));
    if (!p) throw new HttpError(404, 'PROVIDER_NOT_FOUND', `供应商不存在：${id}`);
    if (!p.apiKey) throw new HttpError(400, 'PROVIDER_NO_KEY', '该供应商未配置 API Key');
    return p;
  };

  /** 供应商 baseURL 保存前校验（SSRF：https + 白名单 + 非私有地址） */
  const validateBaseURL = (baseURL) => {
    if (!baseURL) throw new HttpError(400, 'BASE_URL_REQUIRED', '请填写 Base URL');
    try {
      policy.assertAllowedUrl(`${baseURL.replace(/\/+$/, '')}/`);
    } catch (e) {
      throw new HttpError(400, 'BASE_URL_NOT_ALLOWED', e.message);
    }
  };

    const routes = {
    'GET /api/providers/list': async (req) => {
      requireSession(req);
      return { configs: store.listPublic(), activeId: store.getActive()?.id ?? null };
    },

    'POST /api/providers/save': async (req) => {
      requireSession(req);
      const body = await readJson(req, BODY_LIMIT_SMALL);
      const config = body.config ?? {};
      if (!config.id) throw new HttpError(400, 'ID_REQUIRED', '缺少供应商 id');
      if (config.baseURL) validateBaseURL(String(config.baseURL).replace(/\/+$/, ''));
      store.save(config);
      return { configs: store.listPublic() };
    },

    'POST /api/providers/remove': async (req) => {
      requireSession(req);
      const { id } = await readJson(req, BODY_LIMIT_SMALL);
      if (!id) throw new HttpError(400, 'ID_REQUIRED', '缺少供应商 id');
      store.remove(String(id));
      return { configs: store.listPublic() };
    },

    
    /**
     * 查看明文 API Key（「key 不出服务端」的唯一面板例外）：
     *   ① 登录会话硬门禁；② PLITE_ALLOW_REVEAL=0 一键禁用（公网/生产部署建议关闭）；
     *   ③ 每次查看写入数据目录 providers-audit.jsonl（时间 + 用户 + 供应商）。
     * 前端护栏（10s 自动隐藏、只提供复制不持久化）在面板侧实现。
     */
    'POST /api/providers/reveal-key': async (req) => {
      const s = requireSession(req);
      if (process.env.PLITE_ALLOW_REVEAL === '0') {
        throw new HttpError(403, 'REVEAL_DISABLED', '本部署已禁用明文 Key 查看（PLITE_ALLOW_REVEAL=0）');
      }
      const { id } = await readJson(req, BODY_LIMIT_SMALL);
      const p = store.get(String(id ?? ''));
      if (!p) throw new HttpError(404, 'PROVIDER_NOT_FOUND', `供应商不存在：${id}`);
      if (!p.apiKey) throw new HttpError(400, 'PROVIDER_NO_KEY', '该供应商未配置 API Key');
      audit({ op: 'reveal-key', user: s.user?.name ?? 'unknown', providerId: p.id, providerName: p.name });
      return { ok: true, key: p.apiKey };
    },

    'POST /api/providers/set-default': async (req) => {
      requireSession(req);
      const { id } = await readJson(req, BODY_LIMIT_SMALL);
      if (!id) throw new HttpError(400, 'ID_REQUIRED', '缺少供应商 id');
      store.setDefault(String(id));
      return { configs: store.listPublic() };
    },




  };

  return function providersApi(req, res, next) {
    const [pathname] = (req.url ?? '').split('?');
    if (!pathname.startsWith('/api/providers/')) return next?.();
    const handler = routes[`${req.method} ${pathname}`];
    // 未命中路由交给链上后续中间件（探测端点在 model-admin server 半边）;
    // 全链都未认领时由静态层兜底 404。
    if (!handler) return next?.();
    handler(req, res).then(
      (data) => sendJson(res, 200, { ok: true, ...data }),
      (err) => sendError(res, err),
    );
  };
}
