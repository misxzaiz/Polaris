/**
 * `/` 斜杠命令浮窗：在输入框键入 `/` 时浮出，支持实时模糊搜索：
 * - 内置高效工作流命令（/new /compact /draw /map /gallery /apps /yolo /theme /export）
 * - 动态聚合用户自定义提示词标签与快捷短语，一键点亮或插入。
 */
import { useMemo } from 'react';
import { app } from './controller.ts';
import { useStore } from './store.ts';
import type { ThemeId } from '../core/settings.ts';

export interface SlashItem {
  id: string;
  cmd: string;
  title: string;
  desc: string;
  badge?: string;
  run: () => void;
}

const THEME_CYCLE: ThemeId[] = ['aurora', 'obsidian', 'sand', 'forest'];
const THEME_NAME: Record<ThemeId, string> = { aurora: '极光靛', obsidian: '曜石极简', sand: '暖沙阅读', forest: '翡翠森林' };

export function SlashMenu({
  query,
  onClear,
  onFill,
}: {
  query: string;
  onClear: () => void;
  onFill: (text: string) => void;
}): React.JSX.Element | null {
  const settings = useStore(app.store, (s) => s.settings);
  const sessionId = useStore(app.store, (s) => s.sessionId);
  const studyActive = useStore(app.store, (s) => s.studyActive);

  const items = useMemo<SlashItem[]>(() => {
    const base: SlashItem[] = [
      {
        id: 'learn',
        cmd: '/learn',
        title: studyActive ? '退出共视带学模式' : '开启共视可玩带学',
        desc: '进入上下专注分屏：上半屏可玩演播台 + 下半屏私教',
        badge: studyActive ? '进行中' : '演播台',
        run: () => {
          onClear();
          app.toggleStudyMode(!studyActive);
        },
      },
      {
        id: 'browser',
        cmd: '/browser',
        title: '打开内置轻浏览器 / 放视频',
        desc: '应用内流畅播 B 站与视频直链、逛网页，支持 AI 操控',
        badge: '视频',
        run: () => {
          onClear();
          app.openWorkspacePanel('browser');
        },
      },
      {
        id: 'files',
        cmd: '/files',
        title: '打开临时文件与附件箱',
        desc: '管理上传的图片/文档附件与 AI 临时文件(temp:)，支持一键 AI 识图',
        badge: '附件',
        run: () => {
          onClear();
          app.openPanelHub('files');
        },
      },
      {
        id: 'phone',
        cmd: '/phone',
        title: '打开手机控制中枢',
        desc: '手电/音量/亮度/波形震动、罗盘分贝仪、定时文件、Phone Use 与通知自动记账',
        badge: '原生',
        run: () => {
          onClear();
          app.openPanelHub('phone');
        },
      },
      {
        id: 'new',
        cmd: '/new',
        title: '开启新会话',
        desc: '新建空白对话（后台流式不受影响）',
        run: () => {
          onClear();
          app.newSession();
        },
      },
      {
        id: 'compact',
        cmd: '/compact',
        title: '压缩当前上下文',
        desc: '自动生成交接摘要，保留原历史不丢记录',
        run: () => {
          onClear();
          if (!sessionId) {
            app.toast('当前还没有对话内容', 'info');
            return;
          }
          void app.compactSession(sessionId);
        },
      },
      {
        id: 'pet',
        cmd: '/pet',
        title: '打开桌宠工坊',
        desc: '召唤桌宠、切换白模、全部位自由换装与编排动作行为',
        run: () => {
          onClear();
          app.openPanelHub('pet');
        },
      },
      {
        id: 'draw',
        cmd: '/draw',
        title: '让 AI 直接画图',
        desc: '调用直连画图模型生成图片卡并入画廊',
        run: () => onFill('请调用 draw 画图工具生成：'),
      },
      {
        id: 'ledger',
        cmd: '/ledger',
        title: '打开日常记账本',
        desc: '快速记一笔、查看月度收支预算与导出 CSV',
        run: () => {
          onClear();
          app.openPanelHub('ledger');
        },
      },
      {
        id: 'translate',
        cmd: '/translate',
        title: '打开多语翻译',
        desc: '中英日韩多语互译与翻译历史',
        run: () => {
          onClear();
          app.openPanelHub('translate');
        },
      },
      {
        id: 'tokens',
        cmd: '/tokens',
        title: '打开 Token 用量台账',
        desc: '查看每日/每月 Token 消耗与缓存命中率',
        run: () => {
          onClear();
          app.openPanelHub('token-ledger');
        },
      },
      {
        id: 'space',
        cmd: '/space',
        title: '打开个人空间',
        desc: '书签导航、待办与笔记（支持 Supabase 同步）',
        run: () => {
          onClear();
          app.openPanelHub('personal-hub');
        },
      },
      {
        id: 'map',
        cmd: '/map',
        title: '打开地图与地铁',
        desc: '搜索地铁站、规划换乘路线与查天气',
        run: () => {
          onClear();
          app.openPanelHub('map');
        },
      },
      {
        id: 'gallery',
        cmd: '/gallery',
        title: '打开本地画廊',
        desc: '画图模型出图、形象参考库与壁纸停靠',
        run: () => {
          onClear();
          app.openPanelHub('gallery');
        },
      },
      {
        id: 'apps',
        cmd: '/apps',
        title: '打开 HTML 应用架',
        desc: '运行或编辑已保存的交互小应用',
        run: () => {
          onClear();
          app.openPanelHub('apps');
        },
      },
      {
        id: 'yolo',
        cmd: '/yolo',
        title: settings.autonomyMode === 'yolo' ? '退出自由模式' : '开启 AI 自由模式',
        desc: '切换 AI 自主改配置与热部署插件免审批',
        badge: settings.autonomyMode,
        run: () => {
          onClear();
          const next = settings.autonomyMode === 'yolo' ? 'balanced' : 'yolo';
          app.updateSettings({ autonomyMode: next });
          app.toast(next === 'yolo' ? '已开启自由模式（AI 自主操作全自动）' : '已切回标准模式', 'info');
        },
      },
      {
        id: 'theme',
        cmd: '/theme',
        title: '切换外观主题',
        desc: `当前：${THEME_NAME[settings.appearance.theme]}`,
        run: () => {
          onClear();
          const idx = THEME_CYCLE.indexOf(settings.appearance.theme);
          const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
          app.updateSettings({ appearance: { ...settings.appearance, theme: next } });
          app.toast(`已切换主题：${THEME_NAME[next]}`, 'info');
        },
      },
      {
        id: 'export',
        cmd: '/export',
        title: '导出当前会话 Markdown',
        desc: '保存当前对话记录为 .md 文件',
        run: () => {
          onClear();
          if (!sessionId) {
            app.toast('没有可导出的会话', 'info');
            return;
          }
          void app.exportSessionMarkdown(sessionId).then((md) => {
            const name = `polaris-chat-${Date.now().toString(36)}.md`;
            return app.saveTextFile(name, 'text/markdown', md).then((saved) => {
              if (!saved) {
                const blob = new Blob([md], { type: 'text/markdown' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = name;
                document.body.appendChild(a);
                a.click();
                a.remove();
                window.setTimeout(() => URL.revokeObjectURL(url), 4000);
              }
              app.toast('已导出 Markdown', 'info');
            });
          });
        },
      },
    ];

    const tagItems: SlashItem[] = settings.promptTags.map((t) => {
      const on = settings.activePromptTagIds.includes(t.id);
      return {
        id: `tag-${t.id}`,
        cmd: `/#${t.name}`,
        title: `${on ? '关闭' : '点亮'}标签：${t.name}`,
        desc: t.text.slice(0, 36) || '自定义提示词标签',
        badge: on ? '已亮' : undefined,
        run: () => {
          onClear();
          const ids = on ? settings.activePromptTagIds.filter((x) => x !== t.id) : [...settings.activePromptTagIds, t.id];
          app.updateSettings({ activePromptTagIds: ids });
          app.toast(`${on ? '已关闭' : '已点亮'}提示词标签「${t.name}」`, 'info');
        },
      };
    });

    const customItems: SlashItem[] = (settings.ui.customSlashCommands ?? []).map((c, idx) => ({
      id: `custom-${idx}-${c.cmd}`,
      cmd: c.cmd,
      title: c.title || c.cmd,
      desc: c.desc || (c.kind === 'panel' ? `打开面板 ${c.value}` : c.kind === 'app_act' ? `执行 ${c.value}` : c.value.slice(0, 36)),
      badge: '自定义',
      run: () => {
        onClear();
        if (c.kind === 'panel') app.openPanelHub(c.value);
        else if (c.kind === 'app_act') void app.runAppAction(c.value, c.params ?? {}).catch((e) => app.toast(app.errorText(e), 'error'));
        else onFill(c.value);
      },
    }));

    const phraseItems: SlashItem[] = settings.quickPhrases.slice(0, 8).map((p, i) => ({
      id: `phr-${i}`,
      cmd: `/p${i + 1}`,
      title: p,
      desc: '快捷短语（点一下填入）',
      run: () => onFill(p),
    }));

    return [...customItems, ...base, ...tagItems, ...phraseItems];
  }, [settings, sessionId, onClear, onFill]);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!q || q === '/') return items.slice(0, 9);
    const kw = q.startsWith('/') ? q.slice(1) : q;
    return items.filter(
      (it) =>
        it.cmd.toLowerCase().includes(kw) ||
        it.title.toLowerCase().includes(kw) ||
        it.desc.toLowerCase().includes(kw),
    );
  }, [items, q]);

  if (!filtered.length) return null;

  return (
    <div className="pp-slash-menu" role="listbox" aria-label="快捷命令">
      {filtered.slice(0, 8).map((it) => (
        <button key={it.id} type="button" role="option" className="pp-slash-item" onClick={it.run}>
          <span className="pp-slash-cmd">{it.cmd}</span>
          <span className="pp-slash-main">
            <strong>{it.title}</strong>
            <span className="pp-muted pp-small">{it.desc}</span>
          </span>
          {it.badge && <span className="pp-cap-badge">{it.badge}</span>}
        </button>
      ))}
    </div>
  );
}
