import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  base64ToBytes,
  buildMediaTools,
  buildXlsxBytes,
  buildZipBytes,
  colIndexToLetters,
  colLettersToIndex,
  parseDelimitedTable,
  parseXlsxBytes,
  readZipEntries,
  sheetToCsv,
  sniffMediaBytes,
} from '../src/core/media.ts';
import { readTempFile, saveTempFile } from '../src/core/temp-files.ts';

function makeTempKv() {
  const m = new Map();
  return {
    async get(k) { return m.get(k); },
    async set(k, v) { if (v === null) m.delete(k); else m.set(k, structuredClone(v)); },
    async del(k) { m.delete(k); },
    async keys() { return [...m.keys()]; },
  };
}

describe('media push & pure-TS Excel/ZIP/Voice/Video engine v3.7', () => {
  it('sniffs media kinds accurately by magic bytes regardless of misleading file extensions', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    assert.deepEqual(sniffMediaBytes(png, 'fake.txt'), { kind: 'image', ext: 'png', mime: 'image/png' });

    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
    assert.equal(sniffMediaBytes(jpg, 'photo.bin').ext, 'jpg');

    const pdf = new TextEncoder().encode('%PDF-1.7\n...');
    assert.equal(sniffMediaBytes(pdf, 'doc.bin').kind, 'pdf');

    const mp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    assert.equal(sniffMediaBytes(mp4, 'clip.dat').kind, 'video');

    const wav = new TextEncoder().encode('RIFF\x24\x00\x00\x00WAVEfmt ');
    assert.equal(sniffMediaBytes(wav, 'voice.bin').kind, 'audio');

    const apkZip = await buildZipBytes([
      { name: 'AndroidManifest.xml', data: new Uint8Array([1, 2, 3]) },
      { name: 'classes.dex', data: new Uint8Array([4, 5, 6]) },
    ]);
    assert.equal(sniffMediaBytes(apkZip, 'app.zip').kind, 'apk');

    const plainZip = await buildZipBytes([
      { name: 'docs/readme.txt', data: new TextEncoder().encode('hello') },
      { name: 'data/a.json', data: new TextEncoder().encode('{}') },
    ]);
    assert.equal(sniffMediaBytes(plainZip, 'pack.bin').kind, 'archive');
    const entries = readZipEntries(plainZip);
    assert.equal(entries.total, 2);
    assert.equal(entries.entries[0].name, 'docs/readme.txt');
  });

  it('builds and parses multi-sheet real OpenXML .xlsx workbooks with CJK, numbers, XML escaping, and >26 columns', async () => {
    assert.equal(colIndexToLetters(0), 'A');
    assert.equal(colIndexToLetters(25), 'Z');
    assert.equal(colIndexToLetters(26), 'AA');
    assert.equal(colLettersToIndex('AA'), 26);

    const xlsxBytes = await buildXlsxBytes([
      {
        name: '12月支出',
        headers: ['日期', '分类', '金额', '备注'],
        rows: [
          ['2026-12-16', '餐饮', '35.5', '拉面 & 加蛋 <热>'],
          ['2026-12-17', '交通', '22', '地铁 "早高峰"'],
        ],
      },
      {
        name: '汇总',
        headers: ['项', '数值'],
        rows: [['总计', '57.5']],
      },
    ]);

    const sniff = sniffMediaBytes(xlsxBytes, 'anything.bin');
    assert.equal(sniff.kind, 'sheet');
    assert.equal(sniff.ext, 'xlsx');

    const parsed = await parseXlsxBytes(xlsxBytes);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].name, '12月支出');
    assert.deepEqual(parsed[0].headers, ['日期', '分类', '金额', '备注']);
    assert.equal(parsed[0].rows[0][2], '35.5');
    assert.equal(parsed[0].rows[0][3], '拉面 & 加蛋 <热>');
    assert.equal(parsed[0].rows[1][3], '地铁 "早高峰"');
    assert.equal(parsed[1].name, '汇总');
    assert.equal(parsed[1].rows[0][1], '57.5');
  });

  it('parses RFC 4180 CSV/TSV with quoted commas, escaped quotes, and multiline values', () => {
    const csv = '\uFEFF商品,价格,备注\n"苹果,红富士",12.5,"脆甜""包邮"""\n香蕉,8,"一串\n两斤"';
    const sheet = parseDelimitedTable(csv);
    assert.deepEqual(sheet.headers, ['商品', '价格', '备注']);
    assert.equal(sheet.rows.length, 2);
    assert.equal(sheet.rows[0][0], '苹果,红富士');
    assert.equal(sheet.rows[0][2], '脆甜"包邮"');
    assert.equal(sheet.rows[1][2], '一串\n两斤');

    const reCsv = sheetToCsv(sheet);
    assert.ok(reCsv.startsWith('\uFEFF'));
    assert.ok(reCsv.includes('"苹果,红富士"'));
  });

  it('runs all 4 AI media tools: make_sheet, push_media (batch & content), send_voice, and push_video', async () => {
    const kv = makeTempKv();
    const spoken = [];
    const floated = [];
    const tools = buildMediaTools({
      tempKv: kv,
      relay: async () => new Response('col1,col2,col3\na,1,2\nb,3,4', { status: 200, headers: { 'Content-Type': 'text/csv' } }),
      getGalleryItems: () => [],
      getCurrentSessionId: () => 's1',
      speakLocal: async (t) => { spoken.push(t); },
      openFloatingVideo: (url, title) => { floated.push({ url, title }); },
    });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    // 1) make_sheet 生成真实 .xlsx 并落盘 temp:
    const sheetOut = await byName.make_sheet.run({
      title: '预算表',
      sheets: [
        { name: '开支', headers: ['项目', '金额'], rows: [['机票', '1200'], ['酒店', '860']] },
        { name: '备注', headers: ['说明'], rows: [['出差报销']] },
      ],
    });
    assert.equal(sheetOut.card.kind, 'media');
    const sheetItem = sheetOut.card.data.mediaItems[0];
    assert.equal(sheetItem.kind, 'sheet');
    assert.equal(sheetItem.ext, 'xlsx');
    assert.equal(sheetItem.sheets.length, 2);
    assert.ok(sheetItem.tempPath.startsWith('temp:'));
    const storedXlsx = await readTempFile(kv, sheetItem.tempPath);
    assert.ok(storedXlsx?.content?.data);
    const reParsed = await parseXlsxBytes(base64ToBytes(storedXlsx.content.data));
    assert.equal(reParsed[0].rows[0][1], '1200');

    // 2) push_media 直接传 content + filename 生成代码文件卡片
    const codeOut = await byName.push_media.run({
      content: 'console.log("hi polaris");',
      filename: 'demo.js',
      title: '演示脚本',
    });
    assert.equal(codeOut.card.kind, 'media');
    assert.equal(codeOut.card.data.mediaItems[0].kind, 'text');
    assert.ok(codeOut.card.data.mediaItems[0].textPreview.includes('hi polaris'));

    // 3) push_media 批量推送 temp: 图片 + 刚生成的表格
    const imgSaved = await saveTempFile(kv, {
      name: 'pic.png',
      mime: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      source: 'upload',
    });
    const batchOut = await byName.push_media.run({
      paths: [imgSaved.path, sheetItem.tempPath],
      title: '打包交付',
    });
    assert.equal(batchOut.card.data.mediaItems.length, 2);
    assert.equal(batchOut.card.data.mediaItems[0].kind, 'image');
    assert.equal(batchOut.card.data.mediaItems[1].kind, 'sheet');

    // 4) send_voice 离线语音卡片 + autoPlay
    const voiceOut = await byName.send_voice.run({
      text: '你好，今天的天气很晴朗！',
      voice: '温柔女声',
      autoPlay: true,
    });
    assert.equal(voiceOut.card.kind, 'media');
    assert.equal(voiceOut.card.data.mediaItems[0].kind, 'audio');
    assert.equal(voiceOut.card.data.mediaItems[0].ttsText, '你好，今天的天气很晴朗！');
    assert.equal(spoken.length, 1);

    // 5) push_video 直链视频 + openFloating
    const vidOut = await byName.push_video.run({
      path: 'https://example.com/demo.mp4',
      title: '演示视频',
      openFloating: true,
    });
    assert.equal(vidOut.card.kind, 'media');
    assert.equal(vidOut.card.data.mediaItems[0].kind, 'video');
    assert.equal(vidOut.card.data.mediaItems[0].url, 'https://example.com/demo.mp4');
    assert.equal(floated.length, 1);
  });

  it('builds and parses large multi-column .xlsx (>120KB XML) without TransformStream backpressure deadlock', async () => {
    const headers = ['序号', '日期', '部门', '姓名', '项目名称', '分类', '单价', '数量', '小计', '状态', '审批人', '备注说明'];
    const rows = Array.from({ length: 300 }, (_, i) => [
      String(i + 1),
      `2026-12-${String((i % 28) + 1).padStart(2, '0')}`,
      `研发中心-${i % 6}组`,
      `成员${i + 1}`,
      `移动端离线数据处理与性能优化专项任务 #${i + 1}`,
      i % 2 === 0 ? '差旅报销' : '采购支出',
      String(((i % 50) + 10) * 1.5),
      String((i % 9) + 1),
      String((((i % 50) + 10) * 1.5 * ((i % 9) + 1)).toFixed(2)),
      i % 3 === 0 ? '已审批' : '待复核',
      `主管${(i % 4) + 1}`,
      `包含特殊字符 <测试> & "引号" 以及较长中文描述用于确保工作表 XML 超过 120KB 缓冲水位 (${i})`,
    ]);

    const xlsxBytes = await buildXlsxBytes([{ name: '年度明细', headers, rows }]);
    assert.ok(xlsxBytes.byteLength > 2000);
    const parsed = await parseXlsxBytes(xlsxBytes);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].rows.length, 300);
    assert.equal(parsed[0].rows[0][4], rows[0][4]);
    assert.equal(parsed[0].rows[299][11], rows[299][11]);

    // 同步验证 make_sheet + push_media 端到端链路
    const kv = makeTempKv();
    const tools = buildMediaTools({
      tempKv: kv,
      relay: async () => new Response('', { status: 404 }),
      getGalleryItems: () => [],
      getCurrentSessionId: () => 's_large',
    });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.ok((byName.make_sheet.timeoutMs ?? 0) > 0, 'make_sheet should define a safeguard timeoutMs');
    assert.ok((byName.push_media.timeoutMs ?? 0) > 0, 'push_media should define a safeguard timeoutMs');

    const sheetOut = await byName.make_sheet.run({ title: '大表测试', headers, rows });
    const tempPath = sheetOut.card.data.mediaItems[0].tempPath;
    const pushed = await byName.push_media.run({ path: tempPath, title: '回推大表' });
    assert.equal(pushed.card.data.mediaItems[0].sheets[0].rows.length, 300);
  });
});
