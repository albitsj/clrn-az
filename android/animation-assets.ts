import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { expect } from '@playwright/test';

type WebpChunk = { kind: string; payload: Buffer };

/**
 * 解析 WebP 的完整 RIFF 顶层块，含每个块的偶数字节边界。
 * @param bytes - 从已验证 APK 原样取出的 WebP。
 */
function webpChunks(bytes: Buffer): WebpChunk[] {
  if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP'
    || bytes.readUInt32LE(4) + 8 !== bytes.length) throw new Error('无效 WebP RIFF 长度或标记');
  const chunks: WebpChunk[] = [];
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) throw new Error('WebP 块头被截断');
    const size = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    if (end + (size % 2) > bytes.length) throw new Error('WebP 块数据或填充被截断');
    chunks.push({ kind: bytes.toString('ascii', offset, offset + 4), payload: bytes.subarray(offset + 8, end) });
    offset = end + (size % 2);
  }
  return chunks;
}

/**
 * WebP 动画必须含 VP8X animation 标志、ANIM 全局参数和 ANMF 帧；静态图含 VP8 或 VP8L。
 * 拒绝相互矛盾的结构，避免把损坏或未登记的动画误当成静态图。
 * @param bytes - 从 APK 原样取出的 WebP。
 * @returns 静态图返回 0，动画返回真实顶层帧数。单帧动画仍属于动画并接受清单门禁。
 */
export function animatedWebpFrames(bytes: Buffer): number {
  const chunks = webpChunks(bytes);
  const animation = animationFlag(chunks);
  const controls = chunks.filter(chunk => chunk.kind === 'ANIM');
  const frames = chunks.filter(chunk => chunk.kind === 'ANMF');
  const images = chunks.filter(chunk => chunk.kind === 'VP8 ' || chunk.kind === 'VP8L');
  if (animation) {
    validateAnimation(controls, frames, images);
    return frames.length;
  }
  if (controls.length || frames.length || images.length !== 1 || !images[0].payload.length) {
    throw new Error('无效 WebP 静态图或动画标志不匹配');
  }
  return 0;
}

/**
 * 依据 WebP 扩展头的 Animation 位（0x02）区分动画与静态图。
 * @param chunks - 已核对边界的顶层 RIFF 块。
 */
function animationFlag(chunks: WebpChunk[]): boolean {
  const extensions = chunks.filter(chunk => chunk.kind === 'VP8X');
  if (extensions.length === 0) return false;
  if (extensions.length !== 1 || extensions[0].payload.length !== 10) throw new Error('无效 WebP 扩展头');
  return (extensions[0].payload[0] & 0x02) !== 0;
}

/**
 * 核对动画的控制块、帧头和顶层静态图互斥条件；实际帧内容和时长仍由清单 SHA-256 锁定。
 * @param controls - ANIM 全局参数块。
 * @param frames - ANMF 真正的顶层动画帧。
 * @param images - 顶层 VP8 或 VP8L 静态位流。
 */
function validateAnimation(controls: WebpChunk[], frames: WebpChunk[], images: WebpChunk[]): void {
  if (controls.length !== 1 || controls[0].payload.length !== 6 || !frames.length || images.length) {
    throw new Error('无效 WebP 动画控制块、帧或静态图');
  }
  if (frames.some(frame => frame.payload.length <= 16)) throw new Error('WebP 动画帧数据不完整');
}

/**
 * 对真实发布 APK 中全部 WebP 动画做精确视觉素材回归；SHA 覆盖像素、帧序和时长。
 * @param packagePath - 已由 Release 下载器验证的 APK 路径。
 * @param expected - 已审查素材名称、SHA-256 与帧数。
 */
export function comparePackagedAnimations(packagePath: string,
  expected: Record<string, [string, number]>): void {
  const entries = execFileSync('unzip', ['-Z1', packagePath], { encoding: 'utf8' })
    .trim().split('\n').filter(name => name.endsWith('.webp'));
  const observed = new Map<string, number>();
  for (const entry of entries) {
    const bytes = execFileSync('unzip', ['-p', packagePath, entry], { maxBuffer: 10 * 1024 * 1024 });
    const frames = animatedWebpFrames(bytes);
    if (frames === 0) continue;
    const hash = createHash('sha256').update(bytes).digest('hex');
    expect(observed.has(hash), `APK 中不能重复打包同一动画：${entry}`).toBe(false);
    observed.set(hash, frames);
  }
  expect(observed.size, '新增或缺失动画素材须登记并审查').toBe(Object.keys(expected).length);
  for (const [name, [hash, frameCount]] of Object.entries(expected)) {
    expect(observed.get(hash), `${name} 的真实 APK 素材、帧或时长已变化`).toBe(frameCount);
    expect(frameCount, `${name} 不能退化为静态图`).toBeGreaterThan(1);
  }
}
