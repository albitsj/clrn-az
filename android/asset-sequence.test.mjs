import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

const require = createRequire(import.meta.url);
const { captureAssetSequence } = require('./asset-sequence.ts');
const snapshots = new URL('./snapshots/android-35-x86_64-720x1280-en/', import.meta.url);

/** 用已审查的真实素材帧模拟同一条原生采集时间线。
 * @param frames - 完整屏幕帧，首帧同时作为效果播放前后的屏幕。
 * @param regionFrames - 双区域采集的真实原始帧。
 */
function deviceFor(frames, regionFrames = []) {
  const responses = {
    tree: { bounds: { x: 0, y: 0, width: 720, height: 1280 }, children: [] },
    screen: frames[0].toString('base64'),
    motionFrames: [...frames, ...Array(7).fill(frames.at(-1))]
      .map((png, index) => ({ capturedAt: index * 100, png: png.toString('base64') })),
    assetFrames: regionFrames,
  };
  return { _connection: { /** 提供模拟驱动。 */ toImpl: () => ({
    /** 按实际采集协议返回控件树、完整屏幕或时间线。
     * @param method - 原生驱动命令。
     */
    _send: async method => responses[method],
  }) } };
}

test('目录中额外存在备用图不能放行素材主基准的明显差异', async () => {
  const name = 'zhajinhua-prop-tea';
  const frames = ['start', 'peak', 'changed'].map(phase => readFileSync(new URL(`${name}-${phase}.png`, snapshots)));
  const directory = mkdtempSync(path.join(tmpdir(), 'clrn-asset-policy-'));
  try {
    for (const [index, phase] of ['start', 'peak', 'changed'].entries()) {
      writeFileSync(path.join(directory, `${name}-${phase}.png`), frames[index]);
    }
    writeFileSync(path.join(directory, `${name}-peak-alternate.png`), frames[1]);
    const wrong = PNG.sync.read(frames[1]);
    wrong.data.fill(0);
    for (let offset = 3; offset < wrong.data.length; offset += 4) wrong.data[offset] = 255;
    writeFileSync(path.join(directory, `${name}-peak.png`), PNG.sync.write(wrong));
    const info = { config: { updateSnapshots: 'none' }, /** 本例不保存附件。 */ attach: async () => {},
      /** 使用真实文件系统中的主图及未登记备用图。
       * @param file - 基准名。
       */
      snapshotPath: file => path.join(directory, file) };
    const { width, height } = PNG.sync.read(frames[0]);
    await assert.rejects(captureAssetSequence(deviceFor(frames), name, info,
      { x: 0, y: 0, width, height }, async () => {}), /peak 视觉回归/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('登记的飞行位置锚点缺失必须失败，不能因主图匹配而静默跳过', async () => {
  const name = 'texas-prop-tea';
  const body = ['start', 'peak', 'changed'].map(phase => PNG.sync.read(readFileSync(new URL(`${name}-${phase}.png`, snapshots))));
  const flight = ['start', 'peak', 'changed'].map(phase => PNG.sync.read(readFileSync(new URL(`${name}-flight-${phase}.png`, snapshots))));
  const frames = body.map((picture, index) => {
    const canvas = new PNG({ width: picture.width + flight[index].width, height: Math.max(picture.height, flight[index].height) });
    PNG.bitblt(picture, canvas, 0, 0, picture.width, picture.height, 0, 0);
    PNG.bitblt(flight[index], canvas, 0, 0, flight[index].width, flight[index].height, picture.width, 0);
    return PNG.sync.write(canvas);
  });
  const regionFrames = [0, 1, 2, ...Array(7).fill(2)].map((index, sample) => ({ capturedAt: sample * 100,
    regions: [body[index], flight[index]].map(part => PNG.sync.write(part).toString('base64')) }));
  const missing = `${name}-flight-peak-alternate.png`;
  const info = { config: { updateSnapshots: 'none' }, /** 本例不保存附件。 */ attach: async () => {},
    /** 仅模拟一个已登记的真实锚点文件丢失。
     * @param file - 基准名。
     */
    snapshotPath: file => fileURLToPath(new URL(file === missing ? `missing/${file}` : file, snapshots)) };
  await assert.rejects(captureAssetSequence(deviceFor(frames, regionFrames), name, info,
    { x: 0, y: 0, width: body[0].width, height: body[0].height }, async () => {},
    { x: body[0].width, y: 0, width: flight[0].width, height: flight[0].height }),
  error => error.code === 'ENOENT' && error.path.endsWith(missing));
});

for (const name of ['texas-prop-beer', 'zhajinhua-prop-beer', 'texas-prop-tea', 'zhajinhua-prop-water']) test(`${name} 同一触发通过双区域无损采集并保存全部原始候选`, async () => {
  const regions = [{ x: 0, y: 460, width: 180, height: 230 }, { x: 120, y: 700, width: 220, height: 340 }];
  const phases = ['start', 'peak', 'changed'].map(phase => [
    readFileSync(new URL(`${name}-${phase}.png`, snapshots)),
    readFileSync(new URL(`${name}-flight-${phase}.png`, snapshots)),
  ]);
  // 仅离线测试构造首尾完整截图；正式驱动仍返回真实屏幕的两个裁切区，不拼接采样图。
  const canvas = new PNG({ width: 720, height: 1280 });
  for (const [index, bytes] of phases[0].entries()) {
    const image = PNG.sync.read(bytes), region = regions[index];
    PNG.bitblt(image, canvas, 0, 0, image.width, image.height, region.x, region.y);
  }
  const samples = [phases[0], phases[1], phases[2], ...Array(7).fill(phases[0])].map((parts, index) => ({
    capturedAt: index * 37, regions: parts.map(png => png.toString('base64')),
  }));
  let triggers = 0, captures = 0;
  const device = { _connection: { /** 模拟独立设备边界。 */ toImpl: () => ({
    /** 用真实基准区域验证生产选择及原有飞行比较。
     * @param method - 驱动命令。
     * @param params - 原始比较区域。
     */
    _send: async (method, params) => {
      if (method === 'tree') return { bounds: { x: 0, y: 0, width: 720, height: 1280 }, children: [] };
      if (method === 'screen') return PNG.sync.write(canvas).toString('base64');
      assert.equal(method, 'assetFrames');
      assert.deepEqual(params, { regions });
      captures++;
      return samples;
    },
  }) } };
  const attachments = new Map();
  const info = { config: { updateSnapshots: 'none' },
    /** 仍读取全部现有正式基准。
     * @param file - 目标基准名称。
     */
    snapshotPath: file => fileURLToPath(new URL(file, snapshots)),
    /** 记录原采样及断言生成的证据。
     * @param key - 证据名称。
     * @param attachment - 生产采样证据。
     */
    attach: async (key, attachment) => attachments.set(key, attachment.body),
  };
  await captureAssetSequence(device, name, info, regions[0], async () => { triggers++; }, regions[1]);
  assert.equal(captures, 1);
  assert.equal(triggers, 1);
  assert.deepEqual(JSON.parse(attachments.get(`${name}-raw-samples`)), { regions, attempts: [{ attempt: 0, frames: samples }] });
});
