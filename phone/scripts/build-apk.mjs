/**
 * 打包 Android 安装包（APK）。同一套代码出两个版本，包名与签名相同，完整版可以直接覆盖安装到轻量版上。
 *
 *   npm run apk                 轻量版：不含内置终端 → release/polaris-phone-<版本>.apk
 *   npm run apk -- --full       完整版：内置 bash 环境 + AI 的 bash 工具 + 终端面板 → release/polaris-phone-<版本>-full.apk
 *
 * 可叠加的开关：
 *   --skip-web     不重新构建网页（网页没改时省时间）
 *   --online       强制联网解析 Gradle 依赖（默认先离线，缺东西才联网）
 *   --with-x86     （完整版）工具箱额外带上 x86_64，给模拟器跑端到端测试用；真机只需要 arm64
 *   --no-toolbox   （完整版）不带内置工具箱，终端会降级成系统自带的 sh，只在调试打包时用
 *
 * 两个版本的差别只有三处：网页构建时的 PHONE_FULL 编译开关（决定有没有终端面板与 bash 工具）、
 * 给 Gradle 的 -PphoneFull（决定 targetSdk 是 28 还是 35，以及原生壳装不装终端引擎）、安装包里带不带工具箱。
 * 完整版的 targetSdk 必须是 28：Android 10 起，targetSdk ≥ 29 的应用不能执行自己数据目录里的程序。
 *
 * 需要本机有 JDK 17+（环境变量 JAVA_HOME）和 Android SDK（platforms;android-35、build-tools）。
 * Gradle 的找法：环境变量 GRADLE_BIN（可执行文件）或 GRADLE_HOME → 本机 Gradle 缓存里已下载的
 * 发行版 → PATH 里的 gradle。打出来的是调试签名的包，可以直接安装，行为与正式包一致。
 *
 * 内置工具箱（终端能力的随包层）由 scripts/build-toolbox.mjs 按 toolbox.lock.json 构建，产物缓存在
 * .build/toolbox/out/；这里只负责把它拷进安装包，缺产物时会自动构建一次（首次需要联网取包）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANDROID = path.join(ROOT, 'android');
const WWW = path.join(ANDROID, 'app', 'src', 'main', 'assets', 'www');
const RELEASE = path.join(ROOT, 'release');
const TOOLBOX_OUT = path.join(ROOT, '.build', 'toolbox', 'out');
const TOOLBOX_ASSETS = path.join(ANDROID, 'app', 'src', 'main', 'assets', 'toolbox');
const IS_WIN = process.platform === 'win32';
const FULL = process.argv.includes('--full');
const SKIP_WEB = process.argv.includes('--skip-web');
const FORCE_ONLINE = process.argv.includes('--online');
const WITH_X86 = process.argv.includes('--with-x86');
const NO_TOOLBOX = process.argv.includes('--no-toolbox');

const log = (msg) => console.log(msg);
const die = (msg) => {
  console.error(`\n打包失败：${msg}\n`);
  process.exit(1);
};

function run(cmd, args, env = process.env) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', env });
  if (r.error) die(`无法执行 ${cmd}：${r.error.message}`);
  if (r.status !== 0) die(`${path.basename(cmd)} 退出码 ${r.status}`);
}

// ---------- 1. 网页 ----------

// 网页里的终端面板、bash 工具等都包在 PHONE_FULL 编译开关后面，轻量版的包里连这些代码都没有
const webEnv = { ...process.env, PHONE_FULL: FULL ? '1' : '0' };
if (!SKIP_WEB) {
  log(`① 构建网页（${FULL ? '完整版' : '轻量版'}）…`);
  const vite = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(vite)) die('缺少依赖，请先执行 npm install');
  run(process.execPath, [vite, 'build'], webEnv);
}
const dist = path.join(ROOT, 'dist');
if (!existsSync(path.join(dist, 'index.html'))) die('dist/index.html 不存在，请去掉 --skip-web 重新执行');

log('② 把网页放进 Android 工程…');
await rm(WWW, { recursive: true, force: true });
await mkdir(WWW, { recursive: true });
await cp(dist, WWW, { recursive: true });

// ---------- 2b. 内置工具箱 ----------

/** 安装包 ABI → Termux 包仓库架构名（见 scripts/build-toolbox.mjs） */
const TOOLBOX_ARCH = { 'arm64-v8a': 'aarch64', x86_64: 'x86_64' };

if (!FULL) {
  log('②b 轻量版：不放内置工具箱');
  await rm(TOOLBOX_ASSETS, { recursive: true, force: true });
} else if (NO_TOOLBOX) {
  log('②b 跳过内置工具箱（--no-toolbox）');
  await rm(TOOLBOX_ASSETS, { recursive: true, force: true });
} else {
  log('②b 放入内置工具箱…');
  const abis = (process.env.PHONE_TOOLBOX_ABIS || (WITH_X86 ? 'arm64-v8a,x86_64' : 'arm64-v8a'))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  await rm(TOOLBOX_ASSETS, { recursive: true, force: true });
  await mkdir(TOOLBOX_ASSETS, { recursive: true });
  let toolBytes = 0;
  for (const abi of abis) {
    const arch = TOOLBOX_ARCH[abi];
    if (!arch) die(`不认识的工具箱 ABI：${abi}（可选 ${Object.keys(TOOLBOX_ARCH).join(' / ')}）`);
    const zip = path.join(TOOLBOX_OUT, `${abi}.zip`);
    if (!existsSync(zip)) {
      log(`   缓存里没有 ${abi}.zip，先构建（首次需要联网取包）…`);
      run(process.execPath, [path.join(ROOT, 'scripts', 'build-toolbox.mjs'), '--arch', arch]);
    }
    if (!existsSync(zip)) die(`工具箱产物缺失：${zip}`);
    await cp(zip, path.join(TOOLBOX_ASSETS, `${abi}.zip`));
    toolBytes += statSync(zip).size;
  }
  const index = path.join(TOOLBOX_OUT, 'toolbox.json');
  if (existsSync(index)) await cp(index, path.join(TOOLBOX_ASSETS, 'toolbox.json'));
  log(`   ${abis.join(' + ')}，共 ${(toolBytes / 1024 / 1024).toFixed(1)} MB`);
}

// ---------- 2. 找 JDK、SDK、Gradle ----------

const javaHome = process.env.JAVA_HOME;
if (!javaHome || !existsSync(path.join(javaHome, 'bin', IS_WIN ? 'java.exe' : 'java'))) {
  die('没有可用的 JAVA_HOME。Android 打包需要 JDK 17 或更新版本，请安装后把 JAVA_HOME 指向它。');
}

function findSdk() {
  for (const p of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT]) if (p && existsSync(p)) return p;
  const candidates = [
    path.join(homedir(), 'AppData', 'Local', 'Android', 'Sdk'),
    path.join(homedir(), 'Android', 'Sdk'),
    path.join(homedir(), 'Library', 'Android', 'sdk'),
    '/opt/android-sdk',
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

const sdk = findSdk();
if (!sdk) die('找不到 Android SDK。请安装 Android Studio 的 SDK，或设置环境变量 ANDROID_HOME。');
const platformJar = path.join(sdk, 'platforms', 'android-35', 'android.jar');
if (!existsSync(platformJar)) die(`Android SDK 里缺少 platforms;android-35（当前 SDK：${sdk}）`);
// local.properties 记下 SDK 位置（本机配置，不进版本库）
await writeFile(path.join(ANDROID, 'local.properties'), `sdk.dir=${sdk.replace(/\\/g, '/').replace(/(^|[^\\]) /g, '$1\\\\ ')}\n`);

function findGradle() {
  const direct = process.env.GRADLE_BIN || (process.env.GRADLE_HOME ? path.join(process.env.GRADLE_HOME, 'bin', IS_WIN ? 'gradle.bat' : 'gradle') : null);
  if (direct && existsSync(direct)) return direct;
  const exe = path.join('bin', IS_WIN ? 'gradle.bat' : 'gradle');
  const dists = path.join(homedir(), '.gradle', 'wrapper', 'dists');
  if (existsSync(dists)) {
    const found = [];
    for (const name of readdirSync(dists)) {
      // 目录名形如 gradle-8.14.3-bin / gradle-8.14.3-all，里面还有一层随机哈希目录
      const base = path.join(dists, name);
      if (!statSync(base).isDirectory()) continue;
      const ver = (/\d+(\.\d+)+/.exec(name) ?? [])[0];
      if (!ver) continue;
      for (const sub of readdirSync(base)) {
        const p = path.join(base, sub, `gradle-${ver}`, exe);
        if (existsSync(p)) found.push({ p, ver });
      }
    }
    found.sort((a, b) => b.ver.localeCompare(a.ver, 'en', { numeric: true }));
    if (found.length) return found[0].p;
  }
  // 回退查 PATH 中的 gradle（CI 上 gradle/actions/setup-gradle 会注入 PATH）
  const probe = spawnSync(IS_WIN ? 'where' : 'which', [IS_WIN ? 'gradle.bat' : 'gradle'], { encoding: 'utf8' });
  if (probe.status === 0) {
    const hit = String(probe.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).find((p) => p && existsSync(p));
    if (hit) return hit;
  }
  return null;
}

const gradle = findGradle();
if (!gradle) {
  die('找不到 Gradle。请安装 Gradle 8.13 以上版本，或设置环境变量 GRADLE_HOME / GRADLE_BIN。');
}

log(`   JDK    ${javaHome}`);
log(`   SDK    ${sdk}`);
log(`   Gradle ${gradle}`);

// ---------- 3. 打包 ----------

const env = { ...process.env, JAVA_HOME: javaHome, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk };
// Gradle 客户端那层 JVM 默认按系统编码输出（中文 Windows 上是 GBK），统一成 UTF-8，日志才不会乱码
env.GRADLE_OPTS = `${env.GRADLE_OPTS ?? ''} -Dfile.encoding=UTF-8`.trim();
// Windows 上只能经 shell 执行 .bat；路径用双引号包住，兼容带空格的用户目录
const quote = (s) => `"${s}"`;
const gradleCmd = (args) => (IS_WIN ? [quote(gradle), ...args] : [quote(gradle), ...args]).join(' ');

/** 运行 Gradle：输出原样转印，同时留一份文本，用来判断失败是不是因为离线缺依赖。 */
function gradleBuild(args) {
  return new Promise((resolve) => {
    const child = spawn(gradleCmd(args), { cwd: ANDROID, stdio: ['ignore', 'pipe', 'pipe'], shell: true, env, windowsHide: true });
    let text = '';
    const take = (chunk) => {
      const s = chunk.toString('utf8');
      text += s;
      process.stdout.write(s);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (e) => {
      console.error(`无法执行 Gradle：${e.message}`);
      resolve({ ok: false, missingDeps: false });
    });
    child.on('close', (code) => {
      const missingDeps = /Could not (resolve|find|GET)|offline mode|No cached version|Offline modes/i.test(text);
      resolve({ ok: code === 0, missingDeps });
    });
  });
}

const task = ['assembleDebug', `-PphoneFull=${FULL}`];
log(`③ Gradle ${task.join(' ')}…`);
let r = FORCE_ONLINE ? { ok: false, missingDeps: true } : await gradleBuild(['--offline', '--no-daemon', '-q', ...task]);
if (!r.ok && r.missingDeps) {
  // 只有「离线拿不到依赖」才值得联网重来；代码写错了重试多少次都一样
  log('   离线拿不到全部依赖，改为联网解析后重试…');
  r = await gradleBuild(['--no-daemon', '-q', ...task]);
}
if (!r.ok) die('Gradle 打包失败，看上面的输出');

// ---------- 4. 取出产物 ----------

const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
const built = path.join(ANDROID, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
if (!existsSync(built)) die('Gradle 没有产出 app-debug.apk');
await mkdir(RELEASE, { recursive: true });
const out = path.join(RELEASE, `polaris-phone-${pkg.version}${FULL ? '-full' : ''}.apk`);
await cp(built, out);
log(`\n完成（${FULL ? '完整版' : '轻量版'}）：${out}（${(statSync(out).size / 1024 / 1024).toFixed(1)} MB）`);
log(`安装：adb install -r "${out}"`);
// 让调用方拿得到路径
await writeFile(path.join(tmpdir(), 'polaris-phone-last-apk.txt'), out);
