import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import { loadGameFlow } from './game-flow-fixture.mjs';

const require = createRequire(import.meta.url);
const { decodeSurfaceFrames, retainSurfaceFrames } = require('./surface-frame-images.ts');

/** 为判重创建无压缩像素差异。
 * @param value - RGB 通道值。
 */
function picture(value) {
  const png = new PNG({ width: 4, height: 3 });
  png.data.fill(value);
  for (let index = 3; index < png.data.length; index += 4) png.data[index] = 255;
  return PNG.sync.write(png);
}

test('只去掉连续完全相同帧，单像素差异也保留，并保留原始接收时间及末帧', () => {
  const images = Array.from({ length: 20 }, (_, index) => picture(index >= 8 && index < 12 ? 81 : 80));
  const frames = images.map((_, index) => ({ capturedAt: 100 + index * 17.3 }));
  const retained = retainSurfaceFrames(images, frames);
  assert.deepEqual(retained.map(frame => frame.capturedAt), [frames[0], frames[8], frames[12], frames[19]]
    .map(frame => frame.capturedAt));
  assert.deepEqual(retained[0].sampledAt, frames.map(frame => frame.capturedAt));
  assert.deepEqual(retained.map(frame => Buffer.from(frame.regions[0], 'base64')), [images[0], images[8], images[12], images[19]]);
});

test('采样不足或变化帧溢出必须失败，不能丢失不利画面后通过', () => {
  assert.throws(() => retainSurfaceFrames([picture(80)], [{ capturedAt: 1 }]), /不足 20 帧/);
  const images = Array.from({ length: 65 }, (_, index) => picture(index));
  assert.throws(() => retainSurfaceFrames(images, images.map((_, index) => ({ capturedAt: index }))), /64 帧/);
});

test('实际 ffmpeg 无时间补帧解码，保持帧数、顺序和完整 720×680 原始比较区域', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'clrn-surface-decode-test-'));
  const frames = Array.from({ length: 3 }, (_, index) => ({ capturedAt: 100 + index * 57,
    rgb: Buffer.alloc(240 * 426 * 3, index * 60) }));
  try {
    const images = decodeSurfaceFrames(directory, frames, { x: 0, y: 500, width: 720, height: 680 });
    assert.equal(images.length, 3);
    for (const [index, image] of images.entries()) {
      const png = PNG.sync.read(image);
      assert.equal(png.width, 720);
      assert.equal(png.height, 680);
      assert.equal(png.data[0], index * 60);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

for (const [name, bounds] of [
  ['slot-popup-exit', { x: 0, y: 500, width: 720, height: 680 }],
  ['zhajinhua-chat-enter', { x: 110, y: 860, width: 140, height: 310 }],
]) test(`${name} 选择原始采帧，保留原 ROI、报告及单次入口`, async () => {
  let triggers = 0;
  const context = { device: {}, name, region: bounds, info: {},
    /** 只统计每轮的入口触发次数。 */ trigger: () => { triggers++; } };
  const expected = [{ capturedAt: 108.2, png: 'real-png' }];
  /** 正式调用方显式传入的默认录屏器，不能因此错过原始帧路径。 */
  const recordNativeVideoFrames = () => { throw new Error('不应回到 MP4 编码路径'); };
  const { recordTransitionFrames } = loadGameFlow('./transition-frames.ts', {
    './native-sampling': {}, './video-frames': { recordNativeVideoFrames }, './screenshot': {},
    './surface-frame-images': {
      /** 仅替换外部采集边界，验证精确路由与上下文。
       * @param request - 传给采帧器的真实参数。
       */
      recordSurfaceRegion: async request => {
        assert.deepEqual(request, { ...context, bounds });
        await request.trigger();
        return expected;
      },
    },
  });
  assert.equal(await recordTransitionFrames(context), expected);
  assert.equal(triggers, 1);
  assert.equal(await recordTransitionFrames(context, recordNativeVideoFrames), expected);
  assert.equal(triggers, 2);
});

for (const name of ['texas-holdem-chat-enter', 'zhajinhua-chat-exit']) test(`${name} 仍沿用既有录屏路径`, async () => {
  const { recordTransitionFrames } = loadGameFlow('./transition-frames.ts', {
    './video-frames': { /** 返回本轮既有录屏像素。 */ recordNativeVideoFrames: async () => [picture(80)] },
    './surface-frame-images': { /** 非指定转场不能改用原始帧。 */ recordSurfaceRegion: () => { throw new Error('不应切换录制方式'); } },
  });
  const frames = await recordTransitionFrames({ device: {}, name, region: { x: 110, y: 860, width: 140, height: 310 },
    info: {}, /** 路由测试不执行真实入口。 */ trigger: () => {} });
  assert.deepEqual(frames, [{ capturedAt: 0, png: picture(80).toString('base64') }]);
});

test('原始帧报告写入失败仍返回同一批真实像素且只触发一次', async () => {
  const { loadGameFlow } = await import('./game-flow-fixture.mjs');
  const samples = Array.from({ length: 20 }, (_, index) => ({ capturedAt: 100 + index * 17,
    rgb: Buffer.alloc(240 * 426 * 3, index >= 8 && index < 12 ? 81 : 80) }));
  let triggered = 0;
  const { recordSurfaceRegion } = loadGameFlow('./surface-frame-images.ts', {
    'node:child_process': require('node:child_process'), 'node:fs': require('node:fs'),
    'node:os': require('node:os'), 'node:path': { default: path }, pngjs: { PNG },
    './animation-diagnostics': {}, './native-sampling': require('./native-sampling.ts'),
    './surface-frame-recording': {
      /** 仅替换设备流，仍经真实 ffmpeg 解码和像素保留逻辑。
       * @param trigger - 原始入口。
       */
      collectSurfaceFrames: async trigger => {
        await trigger();
        return { frames: samples, stderr: '', stoppedTailBytes: 0 };
      },
    },
  });
  const images = await recordSurfaceRegion({ name: 'slot-popup-exit',
    bounds: { x: 0, y: 500, width: 720, height: 680 },
    /** 统计真实入口只触发一次。 */ trigger: () => { triggered++; },
    info: { /** 报告不可用不改变采样结果。 */ attach: async () => { throw new Error('unavailable'); } } });
  assert.equal(triggered, 1);
  assert.deepEqual(images.map(image => PNG.sync.read(Buffer.from(image.png, 'base64')).data[0]), [80, 81, 80, 80]);
});
