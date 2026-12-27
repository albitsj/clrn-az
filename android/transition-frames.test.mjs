import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { loadGameFlow } from './game-flow-fixture.mjs';

const require = createRequire(import.meta.url);
const { recordTransitionFrames } = require('./transition-frames.ts');
const { sampleNativeFrames } = require('./native-sampling.ts');
const bounds = { x: 0, y: 500, width: 720, height: 680 };
const images = ['start', 'middle', 'end'].map(phase => readFileSync(new URL(
  `./snapshots/android-35-x86_64-720x1280-en/slot-popup-exit-${phase}.png`, import.meta.url)));

test('显式录制边界仍可重放原始录屏，既有空间错位和闪屏反证继续执行原路径', async () => {
  const device = { _connection: { /** 返回当前测试设备连接。 */ toImpl: () => { throw new Error('不能访问原生设备'); } } };
  const frames = await recordTransitionFrames({ device, name: 'slot-popup-exit', region: bounds,
    /** 重放时不操作设备。 */ trigger: () => {}, info: {} }, async () => images);
  assert.deepEqual(frames.map(frame => frame.capturedAt), [0, 33, 66]);
});

test('真实起手牌转场使用源帧时间，保留同一入口和比较区域', async () => {
  const calls = [];
  /** 起手牌不得走可能丢帧的固定帧率路径。 */
  const defaultRecorder = () => { throw new Error('不应使用固定帧率解码'); };
  const actual = images.map((png, index) => ({ capturedAt: [0, 11, 29][index], png }));
  const { recordTransitionFrames: capture } = loadGameFlow('./transition-frames.ts', {
    './video-frames': {
      recordNativeVideoFrames: defaultRecorder,
      /** 记录真实入口使用的参数并返回可验证的源时间。
       * @param argumentsList - 当前转场的名称、范围、入口及报告。
       */
      recordNativeVideoFramesWithSourceTime: async (...argumentsList) => { calls.push(argumentsList); return actual; },
    },
    './surface-frame-images': {},
  });
  const name = 'texas-preflop-cards';
  const region = { x: 360, y: 1054, width: 137, height: 102 };
  /** 标记真实触发回调在录制边界原样传递。 */
  const trigger = () => {};
  const info = {};
  const frames = await capture({ device: {}, name, region, trigger, info }, defaultRecorder);
  assert.deepEqual(calls, [[name, region, trigger, info]]);
  assert.deepEqual(frames, actual.map(({ capturedAt, png }) => ({ capturedAt, png: png.toString('base64') })));
});

for (const failure of ['driver', 'deadline']) {
  test(`${failure} 失败后不再点击真实入口，也不留下未处理的异步拒绝`, async () => {
    let triggers = 0;
    const original = new Error('native driver unavailable');
    const connection = { /** 模拟设备不可用或永不返回。 */ _send: async () => {
      if (failure === 'driver') throw original;
      return new Promise(() => {});
    } };
    await assert.rejects(sampleNativeFrames(connection, { name: 'panel', method: 'panelFrames', timeoutMs: 10,
      /** 失败后不能发生的真实操作。 */ trigger: () => { triggers++; } }), failure === 'driver' ? original : /原生采集超时/);
    await setTimeout(350);
    assert.equal(triggers, 0);
  });
}
