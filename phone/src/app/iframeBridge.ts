/**
 * 沙箱 iframe 受控双向通信桥 v2.0（宿主能力总线 + AI 双向面板操控 RPC）：
 * - 完整处理 window.polaris v2 全部 8 大命名空间：
 *   ai / media / device / storage(kv+collection) / net(http) / host / panel(双向RPC+事件总线) / ui
 * - 自动将挂载中的插件/HTML 应用注册到 panelRuntime，AI 调用 panel_state / panel_act 时
 *   通过 postMessage 下发到沙箱并异步回传执行结果！
 */
import { useEffect, useRef, type RefObject } from 'react';
import { panelRuntime, type PanelActionSpec } from '../core/panel-runtime.ts';
import type { StageDockPos } from '../core/settings.ts';
import { app } from './controller.ts';

export interface SandboxRuntimeError {
  message: string;
  line: number;
  stack: string;
}

export interface IframeBridgeOptions {
  pluginId?: string;
  panelId?: string;
  title?: string;
  initialData?: unknown;
  layoutMode?: 'fill' | 'auto';
  fullscreen?: boolean;
  onResize?: (height: number, auto?: boolean) => void;
  onClose?: () => void;
  onSetFullscreen?: (on: boolean) => void;
  onRuntimeError?: (err: SandboxRuntimeError) => void;
}

export function useIframeBridge(
  iframeRef: RefObject<HTMLIFrameElement | null>,
  opts: IframeBridgeOptions = {},
): void {
  const {
    pluginId,
    panelId,
    title,
    initialData,
    layoutMode = 'auto',
    fullscreen = false,
    onResize,
    onClose,
    onSetFullscreen,
    onRuntimeError,
  } = opts;
  const stateRef = useRef<Record<string, unknown>>({});
  const actionsRef = useRef<PanelActionSpec[]>([]);
  const pendingActs = useRef(new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number }>());
  const layoutRef = useRef<{ layoutMode: 'fill' | 'auto'; fullscreen: boolean }>({ layoutMode, fullscreen });
  layoutRef.current = { layoutMode, fullscreen };
  const cbsRef = useRef({ onResize, onClose, onSetFullscreen, onRuntimeError });
  cbsRef.current = { onResize, onClose, onSetFullscreen, onRuntimeError };

  // 布局模式或全屏状态变化时，热通知已挂载沙箱，不重载 iframe
  useEffect(() => {
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: 'polaris:layout-change', layoutMode, fullscreen },
        '*',
      );
    } catch {
      /* ignore */
    }
  }, [iframeRef, layoutMode, fullscreen]);

  useEffect(() => {
    const effectivePanelId = panelId || (pluginId ? `plugin:${pluginId}` : undefined);
    let unregisterPanel: (() => void) | null = null;

    const registerNow = (): void => {
      if (!effectivePanelId) return;
      unregisterPanel?.();
      unregisterPanel = panelRuntime.register({
        id: effectivePanelId,
        title: title || effectivePanelId,
        kind: effectivePanelId.startsWith('app:') ? 'app' : 'plugin',
        getState: () => ({ ...stateRef.current }),
        actions: actionsRef.current,
        invoke: (action, params) =>
          new Promise((resolve, reject) => {
            const win = iframeRef.current?.contentWindow;
            if (!win) {
              reject(new Error(`面板「${effectivePanelId}」窗口未就绪`));
              return;
            }
            const actId = `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
            const timer = window.setTimeout(() => {
              pendingActs.current.delete(actId);
              reject(new Error(`面板动作「${action}」执行超时`));
            }, 15_000);
            pendingActs.current.set(actId, { resolve, reject, timer });
            win.postMessage({ type: 'polaris:panel-act', actId, action, params }, '*');
          }),
      });
    };

    // 转发跨面板事件到沙箱
    const unsubBus = panelRuntime.on('panel:custom', (payload) => {
      const p = payload as { event?: string; data?: unknown; from?: string } | null;
      if (!p?.event || p.from === effectivePanelId) return;
      try {
        iframeRef.current?.contentWindow?.postMessage({ type: 'polaris:event', event: p.event, payload: p.data }, '*');
      } catch {
        /* ignore */
      }
    });

    // 转发存储变更事件到对应插件沙箱，实现 AI 工具写数据后画面秒级同步
    const nsKey = pluginId || 'html-app';
    const unsubStorage = panelRuntime.on('plugin:storage-changed', (payload) => {
      const p = payload as { pluginId?: string; key?: string; collection?: string; op?: string } | null;
      if (!p || p.pluginId !== nsKey) return;
      try {
        iframeRef.current?.contentWindow?.postMessage(
          { type: 'polaris:storage-changed', pluginId: p.pluginId, key: p.key, collection: p.collection, op: p.op },
          '*',
        );
      } catch {
        /* ignore */
      }
    });

    const onMsg = (e: MessageEvent): void => {
      const win = iframeRef.current?.contentWindow;
      if (!win || e.source !== win) return;
      const d = e.data as Record<string, unknown> | null;
      if (!d || typeof d !== 'object') return;
      const type = typeof d.type === 'string' ? d.type : '';
      const reqId = typeof d.reqId === 'string' || typeof d.reqId === 'number' ? d.reqId : undefined;
      const reply = (payload: Record<string, unknown>): void => {
        try {
          win.postMessage({ type: 'polaris:reply', reqId, ...payload }, '*');
        } catch {
          /* iframe 已卸载 */
        }
      };

      // ---------- 生命周期与错误上报 ----------
      if (type === 'polaris:ready') {
        const scheme = app.state.settings.appearance.scheme;
        const dark = scheme === 'dark' || (scheme === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
        registerNow();
        try {
          win.postMessage(
            {
              type: 'polaris:init',
              pluginId: pluginId ?? 'html-app',
              theme: dark ? 'dark' : 'light',
              layoutMode: layoutRef.current.layoutMode,
              fullscreen: layoutRef.current.fullscreen,
              data: initialData ?? null,
            },
            '*',
          );
        } catch {
          /* ignore */
        }
        return;
      }
      if (type === 'polaris:resize') {
        const h = Number(d.height ?? d.h);
        const isAuto = d.auto === true;
        if (isAuto && layoutRef.current.layoutMode === 'fill') return;
        if (Number.isFinite(h) && h >= 80) cbsRef.current.onResize?.(Math.min(1200, Math.round(h)), isAuto);
        return;
      }
      if (type === 'polaris:close') {
        cbsRef.current.onClose?.();
        return;
      }
      if (type === 'polaris:host.setFullscreen') {
        cbsRef.current.onSetFullscreen?.(Boolean(d.on));
        return;
      }
      if (type === 'polaris:runtime-error') {
        cbsRef.current.onRuntimeError?.({
          message: String(d.message ?? '页面脚本执行异常').slice(0, 300),
          line: Number(d.line) || 0,
          stack: String(d.stack ?? '').slice(0, 800),
        });
        return;
      }

      // ---------- AI ↔ 面板双向协议 ----------
      if (type === 'polaris:panel-register') {
        const raw = Array.isArray(d.actions) ? (d.actions as Array<Record<string, unknown>>) : [];
        actionsRef.current = raw
          .filter((a) => typeof a?.name === 'string' && a.name.trim())
          .map((a) => ({
            name: String(a.name).trim(),
            description: String(a.description ?? a.name),
            ...(a.parameters && typeof a.parameters === 'object' ? { parameters: a.parameters as Record<string, unknown> } : {}),
          }));
        registerNow();
        return;
      }
      if (type === 'polaris:panel-state') {
        if (d.state && typeof d.state === 'object' && !Array.isArray(d.state)) {
          stateRef.current = d.state as Record<string, unknown>;
          if (effectivePanelId) panelRuntime.updateSnapshot(effectivePanelId, stateRef.current);
        }
        return;
      }
      if (type === 'polaris:panel-act-reply') {
        const aid = String(d.actId ?? '');
        const p = pendingActs.current.get(aid);
        if (p) {
          window.clearTimeout(p.timer);
          pendingActs.current.delete(aid);
          if (d.ok) p.resolve(d.result);
          else p.reject(new Error(String(d.error || '面板动作执行失败')));
        }
        return;
      }
      if (type === 'polaris:panel-emit') {
        const ev = String(d.event ?? '').trim();
        if (ev) panelRuntime.emit('panel:custom', { event: ev, data: d.payload, from: effectivePanelId });
        return;
      }

      // ---------- 演播台 & 悬浮交互面板统一静默双向感知 ----------
      if (type === 'polaris:study-report') {
        const snap = d.snapshot && typeof d.snapshot === 'object' && !Array.isArray(d.snapshot)
          ? (d.snapshot as Record<string, unknown>)
          : undefined;
        const actText = typeof d.actionText === 'string' ? d.actionText : undefined;
        if (snap) {
          stateRef.current = { ...stateRef.current, ...snap };
          if (effectivePanelId) panelRuntime.updateSnapshot(effectivePanelId, stateRef.current);
        }
        if (effectivePanelId === 'study:stage' || effectivePanelId === 'floating:stage') {
          void app.reportStudyTelemetry(snap, actText);
        }
        return;
      }
      if (type === 'polaris:study-poke') {
        const summary = typeof d.summary === 'string' ? d.summary.trim().slice(0, 200) : '';
        if (summary) {
          const sid = app.state.sessionId;
          if (sid && app.state.turns[sid]) {
            app.enqueueText(summary, sid);
            app.toast(effectivePanelId === 'study:stage' ? '导师正在回复，已排入下一句点评' : 'AI 正在回复，已排入下一条消息', 'info');
          } else {
            void app.send(summary);
          }
        }
        return;
      }
      if (type === 'polaris:study-rewind') {
        const note = typeof d.note === 'string' ? d.note.trim().slice(0, 120) : undefined;
        void app.rewindLastStudyTurn(note);
        return;
      }

      // ---------- 宿主交互 ----------
      if (type === 'polaris:toast') {
        const text = typeof d.text === 'string' ? d.text.trim() : '';
        if (text) app.toast(text.slice(0, 120), d.kind === 'error' ? 'error' : 'info');
        return;
      }
      if (type === 'polaris:ask') {
        const text = typeof d.text === 'string' ? d.text.trim() : '';
        if (!text) return;
        if (d.send === true) void app.send(text.slice(0, 4000));
        else window.dispatchEvent(new CustomEvent('polaris:ask', { detail: text.slice(0, 4000) }));
        return;
      }
      if (type === 'polaris:host.openPanel') {
        const pid = String(d.panelId ?? '').trim();
        if (pid) app.openPanelHub(pid);
        return;
      }
      if (type === 'polaris:host.dockPanel') {
        const pid = String(d.panelId ?? '').trim();
        const pos = String(d.position ?? 'top') as StageDockPos;
        if (pid) {
          app.updateSettings({
            ui: { ...app.state.settings.ui, dockPanelId: pid },
            galleryDock: { ...app.state.settings.galleryDock, position: pos, collapsed: false },
          });
        }
        return;
      }
      if (type === 'polaris:host.memory.list') {
        void app
          .checkPluginPermission(pluginId, 'host', '读取长期记忆列表')
          .then((ok) => (ok ? reply({ ok: true, value: app.state.memory }) : reply({ ok: false, error: '用户拒绝了 host 权限' })));
        return;
      }
      if (type === 'polaris:host.memory.add') {
        void app.checkPluginPermission(pluginId, 'host', '写入长期记忆').then(async (ok) => {
          if (!ok) return reply({ ok: false, error: '用户拒绝了 host 权限' });
          const t = String(d.text ?? '').trim().slice(0, 200);
          if (t) {
            await app.addMemoryItem({
              text: t,
              kind: 'fact',
              source: 'miniapp',
              reason: `来自小应用 ${pluginId || 'html-app'}`,
            });
          }
          reply({ ok: true, value: true });
        });
        return;
      }
      if (type === 'polaris:host.session.current') {
        const sid = app.state.sessionId;
        const meta = app.state.sessions.find((s) => s.id === sid) ?? null;
        return reply({
          ok: true,
          value: meta ? { id: meta.id, title: meta.title, count: meta.count } : null,
        });
      }

      // ---------- 存储：KV + Collection ----------
      const ns = pluginId || 'html-app';
      if (type === 'polaris:kv.get') {
        const key = typeof d.key === 'string' ? d.key.trim() : '';
        if (!key) return reply({ ok: false, error: 'missing key' });
        void app.pluginKvGet(ns, key).then((value) => reply({ ok: true, value }), (err) => reply({ ok: false, error: String(err) }));
        return;
      }
      if (type === 'polaris:kv.set') {
        const key = typeof d.key === 'string' ? d.key.trim() : '';
        if (!key) return reply({ ok: false, error: 'missing key' });
        void app.pluginKvSet(ns, key, d.value).then(() => reply({ ok: true }), (err) => reply({ ok: false, error: String(err) }));
        return;
      }
      if (type === 'polaris:kv.del') {
        const key = typeof d.key === 'string' ? d.key.trim() : '';
        if (!key) return reply({ ok: false, error: 'missing key' });
        void app.pluginKvDel(ns, key).then(() => reply({ ok: true }), (err) => reply({ ok: false, error: String(err) }));
        return;
      }
      if (type === 'polaris:kv.keys') {
        void app.pluginKvKeys(ns).then((value) => reply({ ok: true, value }), (err) => reply({ ok: false, error: String(err) }));
        return;
      }
      if (type === 'polaris:kv.clear') {
        void app.pluginKvClear(ns).then(() => reply({ ok: true }), (err) => reply({ ok: false, error: String(err) }));
        return;
      }
      if (type === 'polaris:col.op') {
        void app
          .pluginCollectionOp(ns, String(d.col ?? 'default'), String(d.op ?? 'list'), {
            id: d.id as string | undefined,
            doc: d.doc as Record<string, unknown> | undefined,
            patch: d.patch as Record<string, unknown> | undefined,
            filter: d.filter as Record<string, unknown> | undefined,
          })
          .then((value) => reply({ ok: true, value }), (err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
        return;
      }

      // ---------- 手机文件体系（单文件选择 / SAF 目录 / temp: 临时空间 / 保存导出） ----------
      if (type === 'polaris:files.op') {
        const op = String(d.op ?? '');
        const labelMap: Record<string, string> = {
          pick: '选择并读取手机本机文件',
          save: '导出保存文件到手机',
          'saf.pick': '选择授权本机文件夹',
          'saf.list': '列出本机授权文件夹',
          'saf.read': '读取本机授权文件夹中的文件',
          'saf.write': '写入本机授权文件夹',
          'saf.delete': '删除本机授权文件夹中的文件',
          'temp.list': '列出临时文件列表',
          'temp.read': '读取临时文件内容',
          'temp.write': '写入临时文件',
          'temp.delete': '删除临时文件',
        };
        void app
          .checkPluginPermission(pluginId, 'files', labelMap[op] || `访问手机文件（${op}）`)
          .then((ok) => {
            if (!ok) return reply({ ok: false, error: '用户拒绝了 files 权限' });
            return app
              .pluginFilesOp(op, d)
              .then((value) => reply({ ok: true, value }), (err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          });
        return;
      }

      // ---------- AI 推理 / 翻译 / 视觉识图 / 画图 / 表格 / 手机设备能力 / 受控联网 / 工具 ----------
      if (type === 'polaris:ai.complete') {
        const req = (d.req ?? {}) as { prompt?: string; messages?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>; system?: string; maxTokens?: number };
        void app
          .checkPluginPermission(pluginId, 'ai', '调用大模型推理')
          .then((ok) => {
            if (!ok) return reply({ ok: false, error: '用户拒绝了 ai 权限' });
            return app
              .pluginAiComplete(req)
              .then((value) => reply({ ok: true, value }), (err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          });
        return;
      }
      if (type === 'polaris:ai.translate') {
        const req = (d.req ?? {}) as { text?: string; from?: string; to?: string; engine?: 'auto' | 'llm' | 'baidu' };
        void app
          .checkPluginPermission(pluginId, 'ai', '调用宿主多语翻译')
          .then((ok) => {
            if (!ok) return reply({ ok: false, error: '用户拒绝了 ai 权限' });
            return app
              .translateText(String(req.text ?? ''), { from: req.from, to: req.to, engine: req.engine, saveHistory: false })
              .then((value) => reply({ ok: true, value }), (err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          });
        return;
      }
      if (type === 'polaris:ai.vision') {
        const req = (d.req ?? {}) as { prompt?: string; image?: string; tempPath?: string; path?: string };
        void app
          .checkPluginPermission(pluginId, 'ai', '调用视觉模型识别图片')
          .then((ok) => {
            if (!ok) return reply({ ok: false, error: '用户拒绝了 ai 权限' });
            return app
              .pluginAiVision(req)
              .then((value) => reply({ ok: true, value }), (err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          });
        return;
      }
      if (type === 'polaris:media.draw') {
        const o = (d.opts ?? {}) as { prompt?: string; size?: string; n?: number; usePersona?: boolean; addToGallery?: boolean };
        void app
          .checkPluginPermission(pluginId, 'media', '调用画图生成图片')
          .then((ok) => {
            if (!ok) return reply({ ok: false, error: '用户拒绝了 media 权限' });
            return app
              .drawImage({ prompt: String(o.prompt ?? ''), size: o.size, n: o.n, usePersona: o.usePersona, addToGallery: o.addToGallery !== false })
              .then(
                (items) => reply({ ok: true, value: items.map((it) => ({ id: it.id, url: it.dataUrl, prompt: it.prompt, model: it.model })) }),
                (err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }),
              );
          });
        return;
      }
      if (type === 'polaris:media.gallery.list') {
        return reply({
          ok: true,
          value: app.state.galleryItems.slice(-24).reverse().map((it) => ({ id: it.id, url: it.dataUrl, scene: it.scene, prompt: it.prompt, at: it.at })),
        });
      }
      if (type === 'polaris:media.op') {
        const op = String(d.op ?? '');
        const perm = op === 'takePhoto' ? 'media' : 'files';
        const label = op === 'takePhoto' ? '调用手机相机拍照' : op === 'parseSheet' ? '解析 Excel/CSV 表格' : '生成 Excel/CSV 表格';
        void app
          .checkPluginPermission(pluginId, perm, label)
          .then((ok) => {
            if (!ok) return reply({ ok: false, error: `用户拒绝了 ${perm} 权限` });
            return app
              .pluginMediaOp(op, d)
              .then((value) => reply({ ok: true, value }), (err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          });
        return;
      }
      if (type === 'polaris:device.op') {
        const op = String(d.op ?? '');
        const permMap: Record<
          string,
          { perm: 'location' | 'clipboard' | 'notify' | 'voice' | 'hardware' | 'files'; label: string } | undefined
        > = {
          location: { perm: 'location', label: '获取手机位置' },
          'clipboard.read': { perm: 'clipboard', label: '读取剪贴板内容' },
          'clipboard.write': { perm: 'clipboard', label: '写入剪贴板内容' },
          notify: { perm: 'notify', label: '发送系统通知' },
          speak: { perm: 'voice', label: '语音朗读文本' },
          hardware: { perm: 'hardware', label: '控制手机硬件（手电筒/音量/亮度等）' },
          sensors: { perm: 'hardware', label: '读取手机传感器/声学采样' },
          schedule: { perm: 'hardware', label: '设置手机闹钟/日程/提醒' },
          saveFile: { perm: 'files', label: '保存文件到手机' },
        };
        const need = permMap[op];
        const runDevice = (): void => {
          void app
            .pluginDeviceOp(op, d)
            .then((value) => reply({ ok: true, value }), (err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
        };
        if (need) {
          void app.checkPluginPermission(pluginId, need.perm, need.label).then((ok) => {
            if (!ok) reply({ ok: false, error: `用户拒绝了 ${need.perm} 权限` });
            else runDevice();
          });
        } else {
          runDevice();
        }
        return;
      }
      if (type === 'polaris:ui.confirm') {
        void app
          .openSandboxConfirm({ title: String(d.title ?? '请确认') })
          .then((ok) => reply({ ok: true, value: ok }));
        return;
      }
      if (type === 'polaris:ui.prompt') {
        void app
          .openSandboxPrompt({ title: String(d.title ?? '请输入'), placeholder: String(d.placeholder ?? '') })
          .then((val) => reply({ ok: true, value: val }));
        return;
      }
      if (type === 'polaris:http') {
        const req = (d.req ?? d) as {
          url?: string;
          method?: string;
          headers?: Record<string, string>;
          body?: unknown;
          timeoutMs?: number;
          responseType?: 'text' | 'json' | 'base64';
        };
        void app
          .checkPluginPermission(pluginId, 'net', `访问网络地址 ${String(req.url ?? '').slice(0, 80)}`)
          .then((ok) => {
            if (!ok) return reply({ ok: false, error: '用户拒绝了 net 权限' });
            return app
              .pluginHttp({
                url: String(req.url ?? ''),
                method: req.method,
                headers: req.headers,
                body: req.body,
                timeoutMs: req.timeoutMs,
                responseType: req.responseType,
              })
              .then((value) => reply({ ok: true, value }), (err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
          });
        return;
      }
      if (type === 'polaris:tool.call') {
        const toolName = typeof d.tool === 'string' ? d.tool.trim() : '';
        const args = d.args && typeof d.args === 'object' && !Array.isArray(d.args) ? (d.args as Record<string, unknown>) : {};
        if (!toolName) return reply({ ok: false, error: 'missing tool' });
        const runCall = (): void => {
          void app
            .invokePluginTool(pluginId, toolName, args)
            .then((result) => reply({ ok: true, result }), (err) => reply({ ok: false, error: err instanceof Error ? err.message : String(err) }));
        };
        if (toolName === 'phone_files' || toolName === 'temp_files') {
          void app.checkPluginPermission(pluginId, 'files', `调用文件工具 ${toolName}`).then((ok) => {
            if (!ok) reply({ ok: false, error: '用户拒绝了 files 权限' });
            else runCall();
          });
          return;
        }
        if (toolName === 'web_search' || toolName === 'web_fetch' || toolName === 'web_fetch_batch' || toolName === 'hot_radar') {
          void app.checkPluginPermission(pluginId, 'net', `调用联网工具 ${toolName}`).then((ok) => {
            if (!ok) reply({ ok: false, error: '用户拒绝了 net 权限' });
            else runCall();
          });
          return;
        }
        runCall();
      }
    };

    window.addEventListener('message', onMsg);
    return () => {
      window.removeEventListener('message', onMsg);
      unsubBus();
      unsubStorage();
      unregisterPanel?.();
      for (const p of pendingActs.current.values()) {
        window.clearTimeout(p.timer);
        p.reject(new Error('面板已卸载'));
      }
      pendingActs.current.clear();
    };
  }, [iframeRef, pluginId, panelId, title, initialData]);
}
