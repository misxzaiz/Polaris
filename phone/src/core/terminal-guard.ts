/**
 * 破坏性命令名单：AI 的 bash 工具默认不弹审批，只对这里判定的命令确认一次。
 *
 * 名单刻意很短，只收「一跑就回不来，并且波及整个家目录或家目录之外」的那几类。
 * 家目录里普通的 `rm -rf build/` 不拦。yolo 与长任务模式下同样生效（见 makeApprovalPolicy），
 * 因为那两档免的是「例行确认」，不是「别把手机清空」。
 *
 * 这里只看命令行的字面结构，不做完整 shell 解析：目的是挡住明显的误操作，
 * 不是安全边界——应用自己的 uid 本来就只够得着自己的数据目录。
 */

/** 删了就回不来的位置：根、家目录本体、共享存储、系统分区 */
const DANGEROUS_TARGETS = new Set([
  '/', '/*',
  '~', '~/', '~/*',
  '$HOME', '$HOME/', '$HOME/*', '${HOME}', '${HOME}/', '${HOME}/*',
  '/root', '/root/', '/root/*',
  '/sdcard', '/sdcard/', '/sdcard/*', '/storage', '/storage/', '/storage/*', '/storage/emulated',
  '/data', '/data/', '/data/*', '/system', '/system/', '/vendor', '/vendor/',
]);

/** 家目录的几种写法：只在这些目录之内的删除不算破坏性 */
const HOME_PREFIXES = [
  '~/',
  '$HOME/',
  '${HOME}/',
  '/root/',
  // 工具箱环境里家目录在手机上的真实路径（/data/data 是 /data/user/0 的符号链接）
  '/data/data/phone.polaris.app/files/home/',
  '/data/user/0/phone.polaris.app/files/home/',
  // 发行版里挂进来的手机家目录
  '/mnt/polaris/',
];

const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'mksh', 'ash']);
/** 只是给后面的命令加前缀的词：跳过它（和它的选项）以后再判断真正的命令 */
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'exec', 'command', 'busybox', 'toybox']);
const FORMATTERS = new Set([
  'mkfs', 'mkfs.ext4', 'mkfs.ext2', 'mkfs.vfat', 'mkfs.f2fs', 'mkfs.exfat',
  'wipefs', 'blkdiscard', 'fastboot', 'flashcp', 'flash_image',
]);
/** 这些选项后面还跟着一个值（sudo -u root、env -U NAME） */
const WRAPPER_VALUE_OPTS = /^(-u|-g|-C|-D|-S|-p|-s|-U)$/;

/** 一条命令被 ; && || | 换行 分开后的每一段 */
function splitSegments(command: string): string[] {
  // 续行符先并回一行，免得 `rm \<换行> -rf /` 被拆成两段看不出来
  return command
    .replace(/\\\r?\n/g, ' ')
    .split(/&&|\|\||[;|\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 按空白切词，带引号的词保持完整 */
function words(segment: string): string[] {
  return segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
}

function stripQuotes(s: string): string {
  return s.replace(/^['"]|['"]$/g, '');
}

function isDangerousTarget(raw: string): boolean {
  const bare = stripQuotes(raw);
  const t = bare.replace(/\/+$/, '') || '/';
  if (DANGEROUS_TARGETS.has(bare) || DANGEROUS_TARGETS.has(t) || DANGEROUS_TARGETS.has(`${t}/*`)) return true;
  // 「当前目录全删」：当前目录很可能就是家目录
  if (t === '.' || t === './*' || t === '*') return true;
  // 往上爬：工具箱环境的家目录只有几层深，再往上就是应用私有数据
  if (t === '..' || t.startsWith('../..')) return true;
  // 绝对路径：家目录之外的一律算（共享存储、系统分区、应用私有数据都在这里）
  if (t.startsWith('/')) return !HOME_PREFIXES.some((p) => t.startsWith(p));
  return false;
}

function isRecursiveRm(args: string[]): boolean {
  let recursive = false;
  let stopFlags = false;
  const targets: string[] = [];
  for (const a of args) {
    if (!stopFlags && a === '--') {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && a.startsWith('-') && a !== '-') {
      if (a === '--recursive' || /^[a-zA-Z]*[rR]/.test(a.slice(1))) recursive = true;
      continue;
    }
    targets.push(a);
  }
  return recursive && targets.some(isDangerousTarget);
}

/** 判断一段命令。遇到「它把判断转交给另一段命令」的写法（sh -c "…"、xargs …）时递归下去 */
function segmentIsDestructive(segment: string, depth: number): boolean {
  if (depth > 4 || !segment) return false;
  const w = words(segment);
  let i = 0;
  // 跳过 FOO=bar 这类前置赋值
  while (i < w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i])) i++;
  const head = stripQuotes(w[i] ?? '').replace(/^.*\//, '').toLowerCase();
  const rest = w.slice(i + 1).map(stripQuotes);
  if (!head) return false;

  if (WRAPPERS.has(head)) {
    let j = 0;
    while (j < rest.length && rest[j].startsWith('-')) {
      const opt = rest[j];
      j++;
      if (WRAPPER_VALUE_OPTS.test(opt) && j < rest.length) j++;
    }
    return segmentIsDestructive(rest.slice(j).join(' '), depth + 1);
  }
  if (SHELLS.has(head)) {
    const ci = rest.indexOf('-c');
    if (ci < 0 || ci + 1 >= rest.length) return false;
    return splitSegments(rest.slice(ci + 1).join(' ')).some((s) => segmentIsDestructive(s, depth + 1));
  }
  if (head === 'xargs') return segmentIsDestructive(rest.join(' '), depth + 1);
  if (head === 'rm') return isRecursiveRm(rest);
  if (FORMATTERS.has(head)) return true;
  if (head === 'dd') return rest.some((a) => /^of=['"]?\/dev\/(block|mmcblk|sd[a-z]|disk)/.test(a));
  if (head === 'chmod' || head === 'chown' || head === 'chgrp') {
    const recursive = rest.some((a) => a === '--recursive' || /^-[a-zA-Z]*[Rr]/.test(a));
    return recursive && rest.some((a) => isDangerousTarget(a));
  }
  if (head === 'find') return rest.includes('-delete') && rest.length > 0 && isDangerousTarget(rest[0]);
  // 直接往块设备里写：cat x > /dev/block/mmcblk0
  if (/>\s*['"]?\/dev\/(block|mmcblk|sd[a-z]|disk)/.test(segment)) return true;
  // fork 炸弹的经典写法 :(){ :|:& };:
  return /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(segment);
}

/** 这条命令在不在破坏性名单上（命令里的任何一段命中就算） */
export function isDestructiveCommand(command: string): boolean {
  if (!command) return false;
  return splitSegments(command).some((s) => segmentIsDestructive(s, 0));
}
