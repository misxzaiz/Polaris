/**
 * 3E 双包分发的离线校验测试（不联网、不跑 Gradle、不发布）：
 *
 * 1. 清单校验规则（scripts/lib/verify-update-manifest-core.mjs，与
 *    AppUpdateActions.validateManifest 原生校验同源）：schema / variant 与文件名约定 /
 *    versionCode / sha256 / size / HTTPS / apkUrl 产物名与域名 / 实文件 sha256+size 一致性，
 *    以及 CLI 入口（scripts/verify-update-manifest.mjs）的参数解析与退出码，逐分支验证；
 * 2. AppUpdateActions.java 静态纪律：按 variant 选清单 URL、拒绝跨类型清单、
 *    旧 full 装机走一次性手工升级说明而非静默跨类型安装；
 * 3. 发布工作流（.github/workflows/release-phone.yml）静态纪律：同一 tag 构建 light 与 full
 *    两个 APK、逐包校验签名/版本/ABI、发布 phone-update.json（light 兼容）与
 *    phone-update-full.json 双清单、上传前先过清单校验器；
 * 4. verify-release-apk.sh 静态纪律：light/full 的 targetSdk（35/28）与 ABI 预期不漂移。
 *
 * 清单 JSON 的校验是真实执行；Java / 工作流 / shell 是源码文本的守门检查——发布链无法在
 * 单测里真机验证，静态断言至少保证规则不被无意识删掉（规则改动必须同步改这里）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateManifest, variantForFile } from '../scripts/lib/verify-update-manifest-core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(ROOT, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'verify-update-manifest.mjs');
const JAVA = path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'phone', 'polaris', 'app', 'AppUpdateActions.java');
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'release-phone.yml');
const VERIFY_APK_SH = path.join(ROOT, 'scripts', 'verify-release-apk.sh');

const goodSha = 'a'.repeat(64);
const baseManifest = {
  schema: 1,
  version: '12.9.0',
  versionCode: 120900,
  variant: 'light',
  apkUrl: 'https://github.com/misxzaiz/Polaris/releases/download/phone-v12.9.0/polaris-phone-12.9.0.apk',
  sha256: goodSha,
  size: 1234567,
  notes: 'Polaris Phone 12.9.0',
};

/** 跑纯函数校验，返回是否通过 */
function check(manifest, file = 'phone-update.json', expect = {}) {
  const errors = [];
  const ok = validateManifest(manifest, file, (m) => errors.push(m), expect);
  return { ok, errors };
}

// ---------------------------------------------------------------------------
// 1. 清单校验规则（纯函数）+ CLI 入口
// ---------------------------------------------------------------------------

test('清单校验：合法的 light 与 full 清单通过', () => {
  const light = check(baseManifest, 'phone-update.json');
  assert.deepEqual([light.ok, light.errors], [true, []]);
  const full = check(
    { ...baseManifest, variant: 'full', apkUrl: baseManifest.apkUrl.replace(/\.apk$/, '-full.apk') },
    'phone-update-full.json',
  );
  assert.deepEqual([full.ok, full.errors], [true, []]);
});

test('清单校验：文件名 → variant 约定', () => {
  assert.equal(variantForFile('phone-update.json'), 'light');
  assert.equal(variantForFile('phone-update-full.json'), 'full');
  assert.equal(variantForFile('/abs/path/phone-update-full.json'), 'full');
});

test('清单校验：schema / versionCode / sha256 / size 各非法值全部拒绝', () => {
  const cases = [
    { ...baseManifest, schema: 2 },
    { ...baseManifest, schema: '1' },
    { ...baseManifest, versionCode: 0 },
    { ...baseManifest, versionCode: -1 },
    { ...baseManifest, versionCode: '120900' },
    { ...baseManifest, sha256: 'XYZ' },
    { ...baseManifest, sha256: 'A'.repeat(63) },
    { ...baseManifest, size: 0 },
    { ...baseManifest, size: -1 },
    { ...baseManifest, size: 64 * 1024 * 1024 + 1 },
    null,
    'not-an-object',
  ];
  for (const [i, manifest] of cases.entries()) {
    const r = check(manifest);
    assert.equal(r.ok, false, `case ${i}（${JSON.stringify(manifest)?.slice(0, 60)}…）应被拒绝`);
    assert.ok(r.errors.length > 0, `case ${i} 应给出失败原因`);
  }
});

test('清单校验：跨类型清单拒绝（light 文件里写 full variant、full 清单指向 light APK）', () => {
  // light 文件名 + full variant
  assert.equal(check({ ...baseManifest, variant: 'full' }).ok, false);
  // full 文件名 + light variant
  assert.equal(check({ ...baseManifest, variant: 'light' }, 'phone-update-full.json').ok, false);
  // full 清单 apkUrl 不带 -full.apk
  assert.equal(
    check({ ...baseManifest, variant: 'full' }, 'phone-update-full.json').ok,
    false,
  );
  // light 清单 apkUrl 指向 -full.apk
  assert.equal(
    check({ ...baseManifest, apkUrl: baseManifest.apkUrl.replace(/\.apk$/, '-full.apk') }).ok,
    false,
  );
});

test('清单校验：非 HTTPS / 非 github.com 域名 / 产物名不符合约定全部拒绝', () => {
  const cases = [
    'http://github.com/misxzaiz/Polaris/releases/download/phone-v12.9.0/polaris-phone-12.9.0.apk',
    'https://evil.example.com/polaris-phone-12.9.0.apk',
    'https://github.com/whatever.apk',
    'https://github.com/misxzaiz/Polaris/releases/download/phone-v12.9.0/polaris-phone-12.9-full.txt',
    'not-a-url',
  ];
  for (const [i, apkUrl] of cases.entries()) {
    const r = check({ ...baseManifest, apkUrl });
    assert.equal(r.ok, false, `case ${i}（${apkUrl}）应被拒绝`);
  }
});

test('清单校验：expect 一致性断言（version / versionCode / tag）', () => {
  const ok = check(baseManifest, 'phone-update.json', { version: '12.9.0', versionCode: '120900', tag: 'phone-v12.9.0' });
  assert.equal(ok.ok, true);
  assert.equal(check(baseManifest, 'phone-update.json', { version: '99.0.0' }).ok, false);
  assert.equal(check(baseManifest, 'phone-update.json', { versionCode: 1 }).ok, false);
  assert.equal(check(baseManifest, 'phone-update.json', { tag: 'phone-v99.0.0' }).ok, false);
});

test('清单校验：--apk 实文件 sha256/size 一致性（一致通过、漂移拒绝）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'polaris-manifest-'));
  const apk = path.join(dir, 'polaris-phone-12.9.0.apk');
  const apkBytes = Buffer.from('fake apk payload for offline check');
  writeFileSync(apk, apkBytes);
  const sha = createHash('sha256').update(apkBytes).digest('hex');

  const good = check({ ...baseManifest, sha256: sha, size: apkBytes.length }, 'phone-update.json', { apkPath: apk });
  assert.deepEqual([good.ok, good.errors], [true, []]);

  const badSize = check({ ...baseManifest, sha256: sha, size: apkBytes.length + 1 }, 'phone-update.json', { apkPath: apk });
  assert.equal(badSize.ok, false);
  assert.ok(badSize.errors.some((e) => e.includes('size 与 APK 不一致')), badSize.errors.join('; '));

  const badSha = check({ ...baseManifest, sha256: goodSha, size: apkBytes.length }, 'phone-update.json', { apkPath: apk });
  assert.ok(badSha.errors.some((e) => e.includes('sha256 与 APK 不一致')), badSha.errors.join('; '));

  const missing = check({ ...baseManifest, sha256: sha, size: apkBytes.length }, 'phone-update.json', { apkPath: path.join(dir, 'nope.apk') });
  assert.ok(missing.errors.some((e) => e.includes('APK 不存在')), missing.errors.join('; '));
});

test('CLI 入口：双清单通过、坏清单非零退出、--expect 断言、缺参数用法提示', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'polaris-manifest-'));
  const light = path.join(dir, 'phone-update.json');
  const full = path.join(dir, 'phone-update-full.json');
  writeFileSync(light, JSON.stringify(baseManifest), 'utf8');
  writeFileSync(
    full,
    JSON.stringify({ ...baseManifest, variant: 'full', apkUrl: baseManifest.apkUrl.replace(/\.apk$/, '-full.apk') }),
    'utf8',
  );

  const out = execFileSync(process.execPath, [SCRIPT, light, full], { encoding: 'utf8' });
  assert.match(out, /PASS .*phone-update\.json/);
  assert.match(out, /PASS .*phone-update-full\.json/);
  assert.match(out, /全部更新清单校验通过/);

  const tagged = execFileSync(
    process.execPath,
    [SCRIPT, light, '--expect-version', '12.9.0', '--expect-tag', 'phone-v12.9.0'],
    { encoding: 'utf8' },
  );
  assert.match(tagged, /PASS/);

  const bad = path.join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify({ ...baseManifest, schema: 2 }), 'utf8');
  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT, light, bad], { stdio: 'pipe' }),
    (e) => String(e.stderr).includes('FAIL') && String(e.stderr).includes('schema'),
  );

  assert.throws(
    () => execFileSync(process.execPath, [SCRIPT], { stdio: 'pipe' }),
    (e) => String(e.stderr).includes('用法'),
  );
});

// ---------------------------------------------------------------------------
// 2. AppUpdateActions.java 静态纪律（原生行为无法在 Node 单测里跑，守门源码规则）
// ---------------------------------------------------------------------------

const javaSrc = readFileSync(JAVA, 'utf8');

test('AppUpdateActions：按 variant 选择清单 URL（light/full 各一份）', () => {
  assert.ok(javaSrc.includes('MANIFEST_URL_LIGHT') && javaSrc.includes('"phone-update.json"'),
    'light 清单常量应指向 phone-update.json');
  assert.ok(javaSrc.includes('MANIFEST_URL_FULL') && javaSrc.includes('"phone-update-full.json"'),
    'full 清单常量应指向 phone-update-full.json');
  assert.match(javaSrc, /manifestUrl\(\)[\s\S]*?"full"\.equals\(variant\(\)\)/,
    'manifestUrl() 必须按 variant() 在两个清单 URL 间选择');
});

test('AppUpdateActions：拒绝跨类型清单（validateManifest 校验 variant）', () => {
  assert.match(javaSrc, /validateManifest[\s\S]*?variant.*\)\.equals\(variant\(\)\)/,
    'validateManifest 必须比较清单 variant 与本机 variant');
  assert.ok(javaSrc.includes('VariantMismatchException'),
    '跨类型应有专门的异常类型，check 才能给出手工升级提示而非普通失败');
});

test('AppUpdateActions：旧 full 装机给出一次性手工升级说明，不静默跨类型', () => {
  assert.match(javaSrc, /ManifestNotFoundException/, '清单 404（旧 full 装机、full 清单未发布）应走手工升级提示');
  assert.match(
    javaSrc,
    /VariantMismatchException \| ManifestNotFoundException[\s\S]*?cb\.fail\(NativeActions\.UNAVAILABLE/,
    '两类「无本类型清单」场景都应映射为 unavailable + 手工升级说明',
  );
  assert.ok(javaSrc.includes('MANUAL_UPDATE_URL') && javaSrc.includes('releases/latest'),
    '手工升级说明必须给出 Release 页地址');
  assert.match(javaSrc, /请手动下载安装[\s\S]*?跨类型自动更新/,
    '提示语必须明说不支持跨类型自动更新，禁止静默跨类型安装');
});

test('AppUpdateActions：双清单共有的校验规则不缩水（versionCode/sha256/HTTPS/size）', () => {
  const v = /private void validateManifest[\s\S]*?\n    \}/.exec(javaSrc)?.[0] ?? '';
  assert.ok(v, 'validateManifest 方法应存在');
  assert.match(v, /versionCode"/, 'versionCode 正数校验');
  assert.match(v, /SHA256_RE/, 'sha256 64 位 hex 校验');
  assert.match(v, /"https"/, 'HTTPS 校验');
  assert.match(v, /MAX_APK_BYTES/, 'size 上限校验');
});

// ---------------------------------------------------------------------------
// 3. 发布工作流静态纪律
// ---------------------------------------------------------------------------

const workflow = readFileSync(WORKFLOW, 'utf8');

test('工作流：同一发布流构建 light，full 按 PHONE_BUILD_FULL 条件构建', () => {
  assert.match(workflow, /npm run apk -- --online/, '应构建轻量版');
  assert.match(workflow, /npm run apk:full -- --online/, '完整版构建命令保留（条件执行）');
  // 完整版默认跳过须由 PHONE_BUILD_FULL 显式开启（2026-12-31：上游 Termux 镜像对 runner 不稳三连败，
  // 用户拍板轻量版优先发布；恢复完整版只需在仓库 Variables 设 PHONE_BUILD_FULL=true）
  assert.match(workflow, /PHONE_BUILD_FULL/, '完整版构建必须有显式开关');
});

test('工作流：light 与 full 各自独立校验签名/版本/ABI', () => {
  const count = (workflow.match(/verify-release-apk\.sh/g) ?? []).length;
  assert.ok(count >= 2, `light 与 full 应各跑一次 verify-release-apk.sh，实际 ${count} 次`);
  assert.match(workflow, /verify-release-apk\.sh light phone\/release phone\/package\.json/);
  assert.match(workflow, /verify-release-apk\.sh full phone\/release phone\/package\.json/);
});

test('工作流：发布双清单且上传前过校验器', () => {
  assert.match(workflow, /phone-update\.json/, 'light 清单（旧装机兼容）');
  assert.match(workflow, /phone-update-full\.json/, 'full 清单');
  assert.match(workflow, /write_manifest light "polaris-phone-\$\{VERSION\}\.apk" phone-update\.json/);
  assert.match(workflow, /write_manifest full "polaris-phone-\$\{VERSION\}-full\.apk" phone-update-full\.json/);
  // 上传清单前必须先跑校验器
  const verifyIdx = workflow.indexOf('scripts/verify-update-manifest.mjs');
  const uploadIdx = workflow.indexOf('Upload Release asset');
  assert.ok(verifyIdx > 0, '清单校验步骤应存在');
  assert.ok(uploadIdx > verifyIdx, '清单校验必须在上传 Release 之前');
  assert.match(
    workflow,
    /phone\/release\/phone-update\.json[\s\S]*?phone\/release\/phone-update-full\.json/,
    'Release 资产应同时上传两份清单',
  );
});

// ---------------------------------------------------------------------------
// 4. verify-release-apk.sh 静态纪律：双包校验参数不漂移
// ---------------------------------------------------------------------------

const verifySh = readFileSync(VERIFY_APK_SH, 'utf8');

test('APK 校验脚本：light=35 / full=28 的 targetSdk 预期不漂移', () => {
  const light = /light\)[\s\S]*?EXPECTED_TARGET_SDK=35/.exec(verifySh)?.[0];
  const full = /full\)[\s\S]*?EXPECTED_TARGET_SDK=28/.exec(verifySh)?.[0];
  assert.ok(light, 'light 分支必须期望 targetSdk 35');
  assert.ok(full, 'full 分支必须期望 targetSdk 28（Android 10 数据目录执行限制）');
});

test('APK 校验脚本：ABI 预期（full 必须带 arm64-v8a 工具箱，light 不带）', () => {
  assert.match(verifySh, /full\)[\s\S]*?arm64-v8a/, 'full 分支必须校验 arm64-v8a');
  const lightBlock = /light\)[\s\S]*?;;/.exec(verifySh)?.[0] ?? '';
  assert.match(lightBlock, /native-code: none/, 'light 分支必须校验无 native-code');
});

test('APK 校验脚本：签名指纹与版本校验对两个变体同样生效', () => {
  assert.match(verifySh, /EXPECTED_CERT_SHA256/, '签名指纹校验');
  assert.match(verifySh, /versionName/, 'versionName 校验');
  assert.match(verifySh, /versionCode/, 'versionCode 校验');
  assert.match(verifySh, /签名指纹与固定 keystore 不一致，将无法覆盖安装/, '签名漂移应报覆盖安装风险');
});
