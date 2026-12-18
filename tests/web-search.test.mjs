import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WEB_SEARCH,
  assertSafeHttpUrl,
  buildFreshQuery,
  extractJsonItems,
  fetchHotRadar,
  fetchWatchSource,
  getByPath,
  normalizeUrlForDedup,
  parseBaiduHtml,
  parseBingHtml,
  parseRssOrAtom,
  parseSoHtml,
  runWebSearch,
  webFetchBatch,
} from '../src/core/web-search.ts';

test('parseSoHtml unpacks m.so.com /jump?u= redirects and skips internal recommendation cards', () => {
  const realUrl = 'https://news.qq.com/rain/a/20260824A0BT';
  const html = `
    <div class="g-card res-list">
      <h3><a href="https://m.so.com/jump?u=${encodeURIComponent(realUrl)}&m=abc">2026社保新规已定！这3件大事要知道 腾讯网</a></h3>
      <p class="summary">全面取消在就业地参加职工社会保险的户籍限制。</p>
    </div>
    <div class="g-card res-list">
      <h3><a href="https://m.so.com/jump?u=${encodeURIComponent('https://m.so.com/s?q=foo')}">2026社保的相关推荐</a></h3>
    </div>
  `;
  const items = parseSoHtml(html, 5);
  assert.equal(items.length, 1);
  assert.equal(items[0].url, realUrl);
  assert.equal(items[0].title, '2026社保新规已定！这3件大事要知道');
  assert.match(items[0].snippet, /户籍限制/);
});

test('parseBingHtml parses b_algo entries and decodes Bing ck redirect', () => {
  const realUrl = 'https://www.mohrss.gov.cn/news/2026-social-security.html';
  const encoded = 'a1' + Buffer.from(realUrl, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const html = `
    <ol id="b_results">
      <li class="b_algo">
        <h2><a href="https://www.bing.com/ck/a?u=${encoded}">2026年最新社保缴费基数调整通知</a></h2>
        <div class="b_caption"><p>多地公布灵活就业社保参保新规与医保衔接细则。</p></div>
      </li>
      <li class="b_algo">
        <h2><a href="https://example.org/fun?utm_source=bing">周末好玩市集攻略</a></h2>
        <p>十个冷门宝藏玩法推荐。</p>
      </li>
    </ol>
  `;
  const items = parseBingHtml(html, 5);
  assert.equal(items.length, 2);
  assert.equal(items[0].url, realUrl);
  assert.equal(items[0].title, '2026年最新社保缴费基数调整通知');
  assert.match(items[0].snippet, /灵活就业/);
  assert.equal(items[1].site, 'example.org');
});

test('parseBaiduHtml extracts search entries cleanly', () => {
  const html = `
    <div class="result c-container">
      <h3><a href="https://news.example.com/a1">医保异地就医结算新变化</a></h3>
      <span class="content-right_8Zs40">直接备案即可全国通用。</span>
    </div>
  `;
  const items = parseBaiduHtml(html, 5);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, '医保异地就医结算新变化');
});

test('parseRssOrAtom handles both RSS 2.0 and Atom feeds', () => {
  const rss = `<?xml version="1.0"?>
    <rss version="2.0"><channel>
      <item>
        <title><![CDATA[人社部发布2026技能补贴政策]]></title>
        <link>https://gov.example.cn/p1?utm_medium=rss</link>
        <description>&lt;p&gt;符合条件最高可领2000元&lt;/p&gt;</description>
        <pubDate>Thu, 17 Dec 2026 08:00:00 GMT</pubDate>
      </item>
    </channel></rss>`;
  const rItems = parseRssOrAtom(rss);
  assert.equal(rItems.length, 1);
  assert.equal(rItems[0].title, '人社部发布2026技能补贴政策');
  assert.match(rItems[0].snippet, /2000元/);

  const atom = `<feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <title>城市周末新展清单</title>
      <link rel="alternate" href="/post/42"/>
      <summary>免费好逛的三个独立空间</summary>
      <updated>2026-12-17T10:00:00Z</updated>
    </entry>
  </feed>`;
  const aItems = parseRssOrAtom(atom, 'https://fun.example.com');
  assert.equal(aItems.length, 1);
  assert.equal(aItems[0].url, 'https://fun.example.com/post/42');
});

test('getByPath & extractJsonItems work declaratively without eval', () => {
  const payload = {
    data: {
      list: [
        { meta: { headline: '周末好去处' }, link: '/spot/1', intro: '<b>很有趣</b>' },
      ],
    },
  };
  assert.equal(getByPath(payload, 'data.list.0.meta.headline'), '周末好去处');
  const items = extractJsonItems(
    payload,
    { itemsPath: 'data.list', titlePath: 'meta.headline', urlPath: 'link', snippetPath: 'intro' },
    'https://api.example.com',
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].url, 'https://api.example.com/spot/1');
  assert.equal(items[0].snippet, '很有趣');
});

test('SSRF protection blocks private hosts unless explicitly trusted', () => {
  assert.throws(() => assertSafeHttpUrl('http://127.0.0.1:8080/secret'), /安全拦截/);
  assert.throws(() => assertSafeHttpUrl('http://192.168.1.10/admin'), /安全拦截/);
  assert.equal(assertSafeHttpUrl('http://192.168.1.10/api', ['192.168.1.10']), 'http://192.168.1.10/api');
});

test('runWebSearch supports explicit API providers without silent fallback', async () => {
  await assert.rejects(
    () => runWebSearch(async () => new Response(''), { ...DEFAULT_WEB_SEARCH, provider: 'tavily', apiKey: '' }, '社保'),
    /API Key/,
  );

  let seenUrl = '';
  const items = await runWebSearch(
    async (req) => {
      seenUrl = req.url;
      return new Response(
        JSON.stringify({
          data: {
            webPages: {
              value: [{ name: '2026灵活就业社保新规', url: 'https://a.cn/1', summary: '缴费更灵活', siteName: '政务网' }],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
    { ...DEFAULT_WEB_SEARCH, provider: 'bocha', apiKey: 'sk-test' },
    '灵活就业社保',
  );
  assert.equal(seenUrl, 'https://api.bochaai.com/v1/web-search');
  assert.equal(items.length, 1);
  assert.equal(items[0].site, '政务网');
});

test('fetchWatchSource web_watch detects unchanged vs changed page content', async () => {
  let body = '<html><head><title>公告页</title></head><body><p>旧公告内容</p></body></html>';
  const relay = async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } });
  const src = {
    id: 's1',
    kind: 'web_watch',
    title: '政策公告',
    config: { url: 'https://gov.example.com/notice' },
    topicIds: ['t1'],
  };
  const r1 = await fetchWatchSource(relay, src, DEFAULT_WEB_SEARCH);
  assert.equal(r1.changed, true);
  assert.equal(r1.items.length, 1);

  const r2 = await fetchWatchSource(relay, { ...src, lastHash: r1.nextHash }, DEFAULT_WEB_SEARCH);
  assert.equal(r2.changed, false);
  assert.equal(r2.items.length, 0);

  body = '<html><head><title>公告页</title></head><body><p>2026新社保补贴开放申报！</p></body></html>';
  const r3 = await fetchWatchSource(relay, { ...src, lastHash: r1.nextHash }, DEFAULT_WEB_SEARCH);
  assert.equal(r3.changed, true);
  assert.equal(r3.items.length, 1);
});

test('buildFreshQuery & normalizeUrlForDedup behave deterministically', () => {
  const d = new Date('2026-12-18T10:00:00Z');
  assert.equal(buildFreshQuery('社保政策', 'month', d), '社保政策 2026年12月');
  assert.equal(buildFreshQuery('2026年12月 社保政策', 'month', d), '2026年12月 社保政策');
  assert.equal(
    normalizeUrlForDedup('https://example.com/a/?utm_source=x&b=2&a=1#top'),
    'https://example.com/a/?a=1&b=2',
  );
});

test('fetchHotRadar aggregates multi-source feeds with per-source fault tolerance and dedup', async () => {
  const relay = async (req) => {
    if (req.url.includes('gov.cn')) {
      return new Response(
        JSON.stringify([{ title: '2026年社保补贴新政策公布', link: 'https://www.gov.cn/1', description: '惠及灵活就业人员', pubDate: '2026-12-18' }]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (req.url.includes('toutiao.com')) {
      return new Response(
        JSON.stringify({ data: [{ Title: '全国周末市集热度大涨', Url: 'https://www.toutiao.com/1', LabelDesc: '热' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('down', { status: 503 });
  };
  const res = await fetchHotRadar(relay, { category: 'all', perSource: 2, maxTotal: 10 });
  assert.ok(res.items.length >= 2);
  assert.ok(res.items.some((x) => x.title.includes('社保补贴')));
  assert.ok(res.items.some((x) => x.title.includes('市集')));
  assert.ok(res.sourceStats.some((s) => s.ok) && res.sourceStats.some((s) => !s.ok));
});

test('webFetchBatch fetches multiple pages concurrently and blocks SSRF private URLs', async () => {
  const relay = async (req) =>
    new Response(`<html><head><title>页面-${req.url.slice(-1)}</title></head><body><p>正文内容 ${req.url}</p></body></html>`, {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
  const res = await webFetchBatch(relay, ['https://a.example.com/1', 'http://127.0.0.1:9000/secret', 'https://b.example.com/2']);
  assert.equal(res.length, 3);
  assert.equal(res[0].ok, true);
  assert.equal(res[1].ok, false);
  assert.match(res[1].error || '', /安全拦截/);
  assert.equal(res[2].ok, true);
});

test('fetchWatchSource supports browser_watch via injected browserExtract', async () => {
  const src = {
    id: 's_bw',
    kind: 'browser_watch',
    title: 'SPA 动态公告',
    config: { url: 'https://spa.example.com/feed' },
    topicIds: ['topic_fun'],
  };
  const out = await fetchWatchSource(
    async () => new Response(''),
    src,
    DEFAULT_WEB_SEARCH,
    { browserExtract: async () => ({ title: '周末新展列表', text: '本周开放三大免票艺术展与夜游市集' }) },
  );
  assert.equal(out.changed, true);
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].title, '周末新展列表');
});
