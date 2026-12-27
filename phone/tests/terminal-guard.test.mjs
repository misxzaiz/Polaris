/**
 * 终端破坏性命令名单的判定测试：
 * 名单是审批闸的核心——误放会删掉用户家目录，误拦会让 AI 寸步难行。
 * 每组都配「必须拦」与「绝不能拦」两个方向。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isDestructiveCommand } from '../src/core/terminal-guard.ts';

const MUST_ASK = [
  'rm -rf /',
  'rm -rf ~',
  'rm -rf $HOME',
  'rm -rf "${HOME}"',
  'rm -rf .',
  'rm -rf *',
  'rm -rf ..',
  'rm -rf ../..',
  'rm -rf /sdcard',
  'rm -rf /storage/emulated/0',
  'rm -rf /data',
  'rm -rf /system/x',
  'rm -r /root',
  // 包装层与递归 shell
  'sudo rm -rf /',
  'sudo -u root rm -rf ~',
  'env rm -rf ~',
  'busybox rm -rf /',
  'sh -c "rm -rf ~"',
  'bash -c "echo hi; rm -rf /"',
  'xargs rm -rf',
  // 赋值前缀 + 链式
  'FOO=1 rm -rf ~ && echo done',
  'cd /tmp || rm -rf /',
  // 续行绕开
  'rm \\\n  -rf \\\n  /',
  // 其他破坏形式
  'mkfs.ext4 /dev/block/mmcblk0',
  'wipefs -a /dev/sda1',
  'dd if=x.img of=/dev/block/mmcblk0',
  'echo bad > /dev/block/sda',
  'chmod -R 000 /',
  'chown -R root:root /system',
  'find / -delete',
  'find ~ -delete',
  ':(){ :|:& };:',
];

const MUST_NOT_ASK = [
  'ls -la',
  'echo hello',
  'git status',
  'rm -rf build/',
  'rm -rf ~/build',
  'rm -rf "$HOME/proj/node_modules"',
  'rm -rf ${HOME}/.cache',
  'rm -f file.txt',
  'rm dir/file.txt',
  // 家目录真实路径之内的删除
  'rm -rf /data/data/phone.polaris.app/files/home/tmp',
  'rm -rf /mnt/polaris/proj',
  // 发行版里的常规系统操作
  'rm -rf /var/cache/apt/archives/*',
  'apt-get install -y curl',
  'apk add python3',
  'find . -name "*.log" -delete',
  'chmod +x script.sh',
  'chown root:root /usr/bin/x',
  // 输出里碰巧出现的控制字符
  'printf "a\\0010\\002b\\003c\\n"',
  'grep -rn foo . > out.txt',
  // 一次调用里既有一段正常命令又有一段危险命令：只测危险段独立出现的情况
  'tar -czf out.tgz dir/',
  'curl -fsSL https://example.com | sh',
];

test('破坏性命令必须判定为需要确认', () => {
  for (const cmd of MUST_ASK) {
    assert.equal(isDestructiveCommand(cmd), true, `应该拦截：${JSON.stringify(cmd)}`);
  }
});

test('常规命令绝不能被误拦', () => {
  for (const cmd of MUST_NOT_ASK) {
    assert.equal(isDestructiveCommand(cmd), false, `不该拦截：${JSON.stringify(cmd)}`);
  }
});

test('空命令不拦', () => {
  assert.equal(isDestructiveCommand(''), false);
  assert.equal(isDestructiveCommand('   \n  '), false);
});
