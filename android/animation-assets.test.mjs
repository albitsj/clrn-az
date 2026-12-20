import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { animatedWebpFrames, comparePackagedAnimations } from './animation-assets.ts';

// 2×2 像素的真实 cwebp 静态资源，以及 webpmux 打包的两帧红蓝动画（100/200ms）。
const lossless = Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvAUAAAAcQ/Y/+ByKi/wEA', 'base64');
const lossy = Buffer.from('UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=', 'base64');
const extended = Buffer.from('UklGRkQAAABXRUJQVlA4WAoAAAAIAAAAAQAAAQAAVlA4TA8AAAAvAUAAAAcQ/Y/+ByKi/wEARVhJRg0AAAB0ZXN0LW1ldGFkYXRhAA==', 'base64');
const animation = Buffer.from('UklGRoQAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAD/////AABBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAABWUDhMDwAAAC8BQAAABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAEAAAEAAMgAAABWUDhMDwAAAC8BQAAABxDR//4HIqL/AQA=', 'base64');
const expected = { reviewed: [createHash('sha256').update(animation).digest('hex'), 2] };

/**
 * 创建真实 ZIP 格式 APK 夹具，使用与生产相同的 unzip 读取入口。
 * @param files - APK 内 WebP 文件名及原始编码字节。
 */
function checkPackage(files) {
  const directory = mkdtempSync(join(tmpdir(), 'android-webp-'));
  try {
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(directory, name), bytes);
    const archive = join(directory, 'sample.apk');
    execFileSync('zip', ['-q', archive, ...Object.keys(files)], { cwd: directory });
    comparePackagedAnimations(archive, expected);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** 用真实 ANMF 帧的时长字段构造仍为动画但 SHA 变更的输入。 */
function changedAnimation() {
  const bytes = Buffer.from(animation);
  const duration = bytes.indexOf('ANMF', 12) + 8 + 12;
  bytes.writeUIntLE(120, duration, 3);
  return bytes;
}

/** 从真实动画移除第二帧但保留动画标志、控制块和完整第一帧。 */
function singleFrameAnimation() {
  const secondFrame = animation.indexOf('ANMF', animation.indexOf('ANMF') + 4);
  const bytes = Buffer.from(animation.subarray(0, secondFrame));
  bytes.writeUInt32LE(bytes.length - 8, 4);
  return bytes;
}

test('真实有损、无损与含扩展头的静态 WebP 不计为动画，真实多帧保持原帧数', () => {
  assert.equal(animatedWebpFrames(lossless), 0);
  assert.equal(animatedWebpFrames(lossy), 0);
  assert.equal(animatedWebpFrames(extended), 0);
  assert.equal(animatedWebpFrames(animation), 2);
  assert.equal(animatedWebpFrames(singleFrameAnimation()), 1);
});

test('拒绝被截断或动画标志与真实帧冲突的 WebP', () => {
  assert.throws(() => animatedWebpFrames(animation.subarray(0, -1)), /无效 WebP/);
  const truncatedPadding = Buffer.from(lossless.subarray(0, -1));
  truncatedPadding.writeUInt32LE(truncatedPadding.length - 8, 4);
  assert.throws(() => animatedWebpFrames(truncatedPadding), /填充被截断/);
  const missingFlag = Buffer.from(animation);
  missingFlag[20] &= ~0x02;
  assert.throws(() => animatedWebpFrames(missingFlag), /动画标志不匹配/);
  const falseFlag = Buffer.from(extended);
  falseFlag[20] |= 0x02;
  assert.throws(() => animatedWebpFrames(falseFlag), /无效 WebP 动画/);
});

test('真实混合 APK 仅匹配已有动画清单，静态图重复不影响动画身份', () => {
  checkPackage({ 'reviewed.webp': animation, 'shop.webp': lossless, 'shop-copy.webp': lossless,
    'metadata.webp': extended, 'lossy.webp': lossy });
});

test('保留未知动画、重复动画、退化静态与时长改变的合并门禁', () => {
  assert.throws(() => checkPackage({ 'reviewed.webp': animation, 'unknown.webp': singleFrameAnimation() }), /动画素材须登记/);
  assert.throws(() => checkPackage({ 'reviewed.webp': animation, 'unknown.webp': changedAnimation() }), /动画素材须登记/);
  assert.throws(() => checkPackage({ 'reviewed.webp': animation, 'copy.webp': animation }), /不能重复打包/);
  assert.throws(() => checkPackage({ 'reviewed.webp': lossless }), /动画素材须登记/);
  assert.throws(() => checkPackage({ 'reviewed.webp': changedAnimation() }), /素材、帧或时长已变化/);
});
