/** 录制真实 Android 转场，待弹窗布局可用后按同一边界解码关键帧。 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { TestInfo } from '@playwright/test';
import { adb } from './device';
import type { ScreenshotBounds } from './screenshot';

export type AnimationRegion = ScreenshotBounds | (() => Promise<ScreenshotBounds>);
type VideoFrame = { capturedAt: number; png: Buffer };
type VideoDecoder<Frame> = (video: string, output: string, region: ScreenshotBounds) => Frame[];

/**
 * 用 SurfaceFlinger 录屏采集短于单次 UiAutomation 截图间隔的转场。
 * @param name - 用于隔离临时录屏和报告附件的效果名。
 * @param region - 绘制区域或录屏完成后读取真实控件边界的回调。
 * @param trigger - 录屏开始后从独立 ADB 连接触发真实入口。
 * @param testInfo - 保存原始视频以便检查每个选出的关键帧。
 */
export async function recordNativeVideoFrames(name: string, region: AnimationRegion,
  trigger: () => unknown, testInfo: TestInfo): Promise<Buffer[]> {
  return recordVideo(name, region, trigger, testInfo, decodeResampledFrames);
}

/** 保留起手牌录屏的全部源帧和实际显示时间。
 * @param name - 本次录屏名称。
 * @param region - 原有比较范围。
 * @param trigger - 同一次真实转场入口。
 * @param testInfo - 原始录像和失败证据的报告。
 */
export async function recordNativeVideoFramesWithSourceTime(name: string, region: AnimationRegion,
  trigger: () => unknown, testInfo: TestInfo): Promise<VideoFrame[]> {
  return recordVideo(name, region, trigger, testInfo, decodeSourceFrames);
}

/** 启动设备录屏，保存原片后解码。
 * @param name - 本次录屏名称。
 * @param region - 原有比较范围。
 * @param trigger - 同一次真实转场入口。
 * @param testInfo - 原始录像和失败证据的报告。
 * @param decode - 读取原片的空间裁切及帧时间策略。
 */
async function recordVideo<Frame>(name: string, region: AnimationRegion, trigger: () => unknown,
  testInfo: TestInfo, decode: VideoDecoder<Frame>): Promise<Frame[]> {
  const serial = process.env.ANDROID_SERIAL || '';
  if (!/^emulator-\d+$/.test(serial)) throw new Error('录屏仅允许专用 Android 模拟器。');
  const directory = path.resolve('.ttyctl', `video-${name}-${Date.now()}`);
  mkdirSync(directory, { recursive: true });
  const remote = `/sdcard/clrn-visual-${process.pid}.mp4`;
  const video = path.join(directory, 'capture.mp4');
  // 模拟器在 360×640 编码时也可能只输出约 13 帧/秒；缩小编码画面以提高短转场的实际采样率。
  const recorder = spawn('adb', ['-s', serial, 'shell', 'screenrecord', '--size', '240x426',
    '--bit-rate', '4000000', '--time-limit', '5', remote], { stdio: ['ignore', 'ignore', 'pipe'] });
  let error = '';
  recorder.stderr.on('data', chunk => { error += String(chunk); });
  const finished = new Promise<void>((resolve, reject) => {
    recorder.once('error', reject);
    recorder.once('close', code => code === 0 ? resolve() : reject(new Error(`Android 录屏失败：${error}`)));
  });
  let attached = false;
  try {
    await Promise.race([setTimeout(1_000), finished.then(() => {
      throw new Error('Android 录屏在触发动画前意外结束。');
    })]);
    await trigger();
    await finished;
    adb('pull', remote, video);
    await testInfo.attach(`${name}-native-video`, { path: video, contentType: 'video/mp4' });
    attached = true;
    const frames = path.join(directory, 'frames');
    mkdirSync(frames);
    const decoded = decode(video, frames, typeof region === 'function' ? await region() : region);
    if (decoded.length < 20) throw new Error('原生录屏不足 20 帧，无法审查弹层转场。');
    return decoded;
  } catch (failure) {
    // 入口核对或点击失败时也先停录并保存原片，不能在 finally 中直接删除现场。
    stopRecorder(recorder);
    await finished.catch(() => undefined);
    if (!attached) {
      await preserveFailedVideo(name, remote, video, testInfo).catch(() => undefined);
    }
    throw failure;
  } finally {
    stopRecorder(recorder);
    try { adb('shell', 'rm', '-f', remote); } catch { /* 清理失败不能覆盖原始采集错误。 */ }
  }
}

/** 两种解码使用相同的空间缩放和裁切。
 * @param region - 原有比较范围。
 */
function cropFilter({ x, y, width, height }: ScreenshotBounds): string {
  return `scale=720:1280:flags=lanczos,crop=${width}:${height}:${x}:${y}`;
}

/** 按文件顺序读取已解码的 PNG。
 * @param output - 本次独立的输出目录。
 */
function readFrames(output: string): Buffer[] {
  return readdirSync(output).filter(file => file.endsWith('.png')).sort()
    .map(file => readFileSync(path.join(output, file)));
}

/** 保留其他转场一直使用的固定帧率解码。
 * @param video - 原始录像。
 * @param output - 本次独立的输出目录。
 * @param region - 原有比较范围。
 */
function decodeResampledFrames(video: string, output: string, region: ScreenshotBounds): Buffer[] {
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', video, '-vf', `fps=30,${cropFilter(region)}`,
    path.join(output, 'frame-%04d.png')], { timeout: 30_000 });
  return readFrames(output);
}

/** 每张 PNG 对应一帧真实录像及其显示时间。
 * @param video - 原始录像。
 * @param output - 本次独立的输出目录。
 * @param region - 原有比较范围。
 */
export function decodeSourceFrames(video: string, output: string, region: ScreenshotBounds): VideoFrame[] {
  const decoded = spawnSync('ffmpeg', ['-y', '-v', 'info', '-i', video, '-vf', `${cropFilter(region)},showinfo`,
    '-vsync', '0', path.join(output, 'frame-%04d.png')], { encoding: 'utf8', timeout: 30_000 });
  if (decoded.error) throw decoded.error;
  if (decoded.status !== 0) throw new Error(`原生录屏解码失败：${decoded.stderr}`);
  const times = [...decoded.stderr.matchAll(/\bn:\s*\d+\s+pts:\s*-?\d+\s+pts_time:(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?=\s|$)/gi)]
    .map(match => Number(match[1]) * 1_000);
  const frames = readFrames(output);
  if (times.length !== frames.length) throw new Error('原生录屏帧与显示时间数量不一致。');
  if (times.some((time, index) => !Number.isFinite(time) || (index > 0 && time < times[index - 1]))) {
    throw new Error('原生录屏显示时间无效或倒序。');
  }
  return frames.map((png, index) => ({ capturedAt: times[index] - times[0], png }));
}

/** 只向仍运行的录屏进程发送一次结束信号。
 * @param recorder - 当前独立录屏进程。
 */
function stopRecorder(recorder: ChildProcess): void {
  if (!recorder.killed && recorder.exitCode === null) recorder.kill('SIGINT');
}

/** 从失败录制中尽量保留原片，不用后续拉取或报告错误替换触发错误。
 * @param name - 当前动画。
 * @param remote - 模拟器上的原始录屏。
 * @param video - 宿主附件路径。
 * @param info - 本轮测试报告。
 */
async function preserveFailedVideo(name: string, remote: string, video: string, info: TestInfo): Promise<void> {
  adb('pull', remote, video);
  await info.attach(`${name}-native-video`, { path: video, contentType: 'video/mp4' });
}
