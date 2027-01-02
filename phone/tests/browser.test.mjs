import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_WEB_BROWSER,
  bilibiliPlayerUrl,
  buildBrowserTools,
  extractBvid,
  formatInspectSummary,
  normalizeBrowserMode,
  normalizeBrowserTarget,
} from '../src/core/browser.ts';
import { buildSandboxedDocument } from '../src/core/htmltext.ts';

describe('built-in light browser engine v3.2', () => {
  it('normalizes modes (floating/top/full/collapsed/hide + legacy aliases) and targets safely', () => {
    assert.equal(normalizeBrowserMode('floating'), 'floating');
    assert.equal(normalizeBrowserMode('collapsed'), 'collapsed');
    assert.equal(normalizeBrowserMode('split'), 'top');
    assert.equal(normalizeBrowserMode('mini'), 'floating');
    assert.equal(normalizeBrowserMode('invalid', 'floating'), 'floating');

    assert.equal(extractBvid('https://www.bilibili.com/video/BV1C81cz6ERU/?p=1'), 'BV1C81cz6ERU');
    const bili = normalizeBrowserTarget({ bvid: 'BV1C81cz6ERU', title: '测试片' });
    assert.equal(bili.kind, 'bilibili');
    assert.equal(bili.recommendedUa, 'desktop');
    assert.ok(bilibiliPlayerUrl('BV1C81cz6ERU').includes('high_quality=1'));

    const mp4 = normalizeBrowserTarget({ url: 'https://cdn.example.com/demo.mp4' });
    assert.equal(mp4.kind, 'video');

    const web = normalizeBrowserTarget({ url: 'https://github.com/openai' });
    assert.equal(web.kind, 'web');
    assert.equal(web.recommendedUa, 'desktop', '普通网页默认推荐 PC 桌面模式');

    assert.throws(() => normalizeBrowserTarget({ url: 'http://127.0.0.1:8080/' }), /环回/);
    assert.throws(() => normalizeBrowserTarget({ url: 'http://localhost:5000/' }), /环回/);
  });

  it('supports desktop-first open, decoupled targetText/text, batch/find/extract/tabs actions', async () => {
    const calls = [];
    const bridge = {
      kind: 'shell',
      async device() { return { platform: 'android', actions: ['browser.open', 'browser.tabs'] }; },
      async relay() { throw new Error('unused'); },
      async events() { return []; },
      async native(action, args) {
        calls.push({ action, args });
        if (action === 'browser.open') {
          return {
            opened: true,
            mode: args.mode || 'floating',
            desktopUa: args.ua !== 'mobile',
            tabCount: 2,
            activeTab: 1,
            title: 'GitHub Desktop View',
            url: args.url,
            viewport: { w: 1280, h: 800, scrollY: 0, scrollHeight: 3200, scrollPct: 25 },
            items: [{ ref: 1, tag: 'input', type: 'search', text: 'Search', inView: true }],
          };
        }
        if (action === 'browser.act' && args.op === 'find') {
          return { ok: true, query: args.query, lines: ['匹配行A'], refs: [{ ref: 5, tag: 'a', text: 'Releases' }] };
        }
        if (action === 'browser.act' && args.op === 'extract') {
          return { ok: true, kind: 'text', totalChars: 5000, offset: args.offset || 0, content: '完整正文片段' };
        }
        if (action === 'browser.act' && args.op === 'batch') {
          return { ok: true, executed: args.steps.length, after: { title: 'Done', url: 'https://example.com/done', items: [] } };
        }
        if (action === 'browser.tabs') {
          return { count: 2, activeTab: 0, tabs: [{ index: 0, active: true, title: '主标签', url: 'https://a.com' }, { index: 1, active: false, title: '弹窗页', url: 'https://b.com' }] };
        }
        return { ok: true };
      },
    };
    const tools = buildBrowserTools({
      bridge: () => bridge,
      supportsNativeBrowser: () => true,
      openWebBrowser: () => {},
      setWebBrowserMode: () => {},
      closeWebBrowser: () => {},
      controlWebVideo: () => ({ ok: true, text: 'ok' }),
      getWebBrowserState: () => EMPTY_WEB_BROWSER,
    });
    const byName = new Map(tools.map((t) => [t.name, t]));

    const openOut = await byName.get('browser_open').run({ url: 'https://github.com/trending' });
    assert.equal(calls[0].args.ua, 'desktop');
    assert.ok(openOut.text.includes('PC电脑版'));
    assert.ok(openOut.text.includes('1280×800'));

    await byName.get('browser_act').run({ action: 'type', targetText: '搜索框', text: 'polaris', submit: true });
    assert.equal(calls[1].args.targetText, '搜索框');
    assert.equal(calls[1].args.text, 'polaris');

    const findOut = await byName.get('browser_act').run({ action: 'find', query: 'Release' });
    assert.ok(findOut.text.includes('[5]<a>Releases'));

    const extOut = await byName.get('browser_act').run({ action: 'extract', kind: 'text', offset: 100 });
    assert.ok(extOut.text.includes('完整正文片段'));

    const batchOut = await byName.get('browser_act').run({
      action: 'batch',
      steps: [{ op: 'click', ref: 1 }, { op: 'type', text: 'abc', submit: true }],
    });
    assert.ok(batchOut.text.includes('连招执行 2 步'));

    const tabsOut = await byName.get('browser_act').run({ action: 'tabs', tabOp: 'list' });
    assert.ok(tabsOut.text.includes('主标签'));
    assert.ok(tabsOut.text.includes('弹窗页'));
  });

  it('injects window.polaris.browser SDK and formats rich DOM+video+href summaries', () => {
    const doc = buildSandboxedDocument('<html><head></head><body>ok</body></html>');
    assert.ok(doc.includes('browser:{open:function'));
    assert.ok(doc.includes('playVideo:function'));

    const txt = formatInspectSummary({
      url: 'https://search.bilibili.com/all?keyword=AI',
      title: 'B站搜索',
      items: [{ ref: 1, tag: 'a', text: 'AI应用开发教程', href: 'https://www.bilibili.com/video/BV1C81cz6ERU' }],
      videos: [{ paused: false, currentTime: 42, duration: 600, rate: 1.5, muted: false }],
      text: '结果列表',
    });
    assert.ok(txt.includes('42s/600s'));
    assert.ok(txt.includes('[1]<a>AI应用开发教程 -> https://www.bilibili.com/video/BV1C81cz6ERU'));
  });

  it('supports background collapsed AI workflow (open background -> type/click -> auto summary -> pop to floating)', async () => {
    const calls = [];
    const bridge = {
      kind: 'shell',
      async device() { return { platform: 'android', actions: ['browser.open'] }; },
      async relay() { throw new Error('unused'); },
      async events() { return []; },
      async native(action, args) {
        calls.push({ action, args });
        if (action === 'browser.open') {
          return {
            opened: true,
            mode: args.mode,
            title: 'B站首页',
            url: args.url,
            items: [{ ref: 1, tag: 'input', text: '搜索' }],
          };
        }
        if (action === 'browser.act') {
          return {
            ok: true,
            typed: args.text,
            after: {
              title: '搜索结果',
              url: 'https://search.bilibili.com',
              items: [{ ref: 2, tag: 'a', text: '测试视频', href: 'https://www.bilibili.com/video/BV1C81cz6ERU' }],
            },
          };
        }
        if (action === 'browser.mode') return { mode: args.mode, desktopUa: true };
        if (action === 'browser.video') return { ok: true, paused: false, currentTime: 72, duration: 600, rate: 1.5, muted: false };
        if (action === 'browser.screenshot') return { mime: 'image/jpeg', data: 'QUJD', url: 'https://www.bilibili.com' };
        return { ok: true };
      },
    };
    const tools = buildBrowserTools({
      bridge: () => bridge,
      supportsNativeBrowser: () => true,
      openWebBrowser: () => {},
      setWebBrowserMode: () => {},
      closeWebBrowser: () => {},
      controlWebVideo: () => ({ ok: true, text: 'ok' }),
      getWebBrowserState: () => EMPTY_WEB_BROWSER,
    });
    const byName = new Map(tools.map((t) => [t.name, t]));

    // 1. 折叠后台静默打开网页，一次就拿到首屏元素编号，且 forceMode=false 不覆写用户态
    const bgOpen = await byName.get('browser_open').run({ url: 'https://www.bilibili.com', background: true });
    assert.equal(calls[0].args.mode, 'collapsed');
    assert.equal(calls[0].args.forceMode, false);
    assert.ok(bgOpen.text.includes('折叠后台态'));
    assert.ok(bgOpen.text.includes('[1]<input>搜索'));

    // 1.5 后续 AI 再次 browser_open 换页面（不传 mode）时不塞默认 mode 覆写用户已折叠状态
    await byName.get('browser_open').run({ bvid: 'BV1C81cz6ERU' });
    assert.equal(calls[1].args.mode, undefined, '未显式指定 mode 时不传递旧默认值覆写用户态');
    assert.equal(calls[1].args.forceMode, false);

    // 2. 折叠态后台输入并提交，直接返回操作后的结果页摘要
    const typeOut = await byName.get('browser_act').run({ action: 'type', ref: 1, text: 'AI教程', submit: true });
    assert.ok(typeOut.text.includes('测试视频'));
    assert.ok(typeOut.text.includes('BV1C81cz6ERU'));

    // 3. 后台操作完成后弹出为悬浮画中画展示给用户
    const popOut = await byName.get('browser_act').run({ action: 'mode', mode: 'floating' });
    assert.ok(popOut.text.includes('floating'));

    // 4. 视频遥控 + 截屏
    const seekOut = await byName.get('browser_act').run({ action: 'seek', value: '+30' });
    assert.ok(seekOut.text.includes('72s/600s'));
    const shotOut = await byName.get('browser_inspect').run({ mode: 'screenshot' });
    assert.equal(shotOut.image?.data, 'QUJD');
  });

  it('v4 zoom action: forwards textZoom to native browser.act and formats the reply', async () => {
    const calls = [];
    const bridge = {
      kind: 'shell',
      async device() { return { platform: 'android', actions: ['browser.open'] }; },
      async relay() { throw new Error('unused'); },
      async events() { return []; },
      async native(action, args) {
        calls.push({ action, args });
        if (action === 'browser.act' && args.op === 'zoom') {
          return { ok: true, textZoom: args.textZoom };
        }
        return { ok: true };
      },
    };
    const tools = buildBrowserTools({
      bridge: () => bridge,
      supportsNativeBrowser: () => true,
      openWebBrowser: () => {},
      setWebBrowserMode: () => {},
      closeWebBrowser: () => {},
      controlWebVideo: () => ({ ok: true, text: 'ok' }),
      getWebBrowserState: () => EMPTY_WEB_BROWSER,
    });
    const zoomTool = tools.find((t) => t.name === 'browser_act');

    const out = await zoomTool.run({ action: 'zoom', textZoom: 140 });
    assert.equal(calls[0].args.op, 'zoom');
    assert.equal(calls[0].args.textZoom, 140);
    assert.ok(out.text.includes('140%'));
    assert.ok(out.text.includes('放大'));
  });
});
