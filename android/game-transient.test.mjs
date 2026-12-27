import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { PNG } from 'pngjs';

const require = createRequire(import.meta.url);
const { captureGame } = require('./game-capture.ts');
const { capturePredictionResult, captureToast } = require('./game-transient.ts');

/** 只替换设备边界，验证游戏截图入口的原生采集和触发调用顺序。
 * @param waitForSampler - 当前 Toast 是否使用独立输入。
 */
async function toastOrder(waitForSampler) {
  const order = [];
  const expectedLookupText = waitForSampler ? '40' : undefined;
  const tree = { bounds: { x: 0, y: 0, width: 720, height: 1280 }, children: [] };
  let finish, token;
  const device = { _connection: { /** 返回本次测试的原生通道。 */ toImpl: () => ({
    /** 采集必须等待触发，旧路径触发后可立即返回。
     * @param method - 原生驱动方法。
     * @param parameters - 采集提示与随机标记。
     */
    _send: async (method, parameters) => {
      if (method === 'tree') return tree;
      assert.equal(method, 'transientFrames');
      assert.equal(parameters.resource, 'toastText1');
      assert.equal(parameters.toastExpectedText, expectedLookupText);
      token = parameters.readyToken;
      order.push('采集');
      if (order.includes('触发')) return [];
      return new Promise(resolve => { finish = resolve; });
    },
  }) }, /** 返回本轮就绪标记。 */ shell: async () => Buffer.from(token) };
  /** 记录一次提示触发并让采集返回。 */
  const trigger = async () => { order.push('触发'); finish?.([]); return '40'; };
  const input = waitForSampler ? {
    expectedText: '　40　',
    /** 在背景检查结束后准备独立输入。 */
    prepareForSampler: async () => { order.push('准备输入'); return trigger; },
  } : trigger;
  const info = { /** 记录背景树附件，确认准备输入没有早于背景检查。
     * @param name - 附件名。
     */ attach: async name => {
    if (name.endsWith('-native-tree')) order.push('背景');
  } };
  await assert.rejects(captureGame(device, '提示', info, 'toastText1', undefined, [], input),
    /提示可见时必须采集至少两帧真实屏幕/);
  return order;
}

test('已准备的独立输入先启动采集，普通 Toast 保持先触发再采集', async () => {
  assert.deepEqual(await toastOrder(true), ['背景', '准备输入', '采集', '触发']);
  assert.deepEqual(await toastOrder(false), ['背景', '触发', '采集']);
});

test('预测结果先开始原生采集再发送事件，缺少真实提示帧时仍然失败', async () => {
  const order = [];
  let finish;
  let token;
  const device = { _connection: { /** 返回本测试的原生驱动替身。 */ toImpl: () => ({
    /** 记录原生采集开始时间，并等待回放事件。
     * @param method - 原生驱动方法。
     * @param parameters - 提示节点参数。
     */
    _send: (method, parameters) => {
      assert.equal(method, 'transientFrames');
      assert.equal(parameters.resource, 'bet-next-hand-result-amount');
      assert.equal(parameters.toastExpectedText, undefined);
      token = parameters.readyToken;
      order.push('开始采集');
      return new Promise(resolve => { finish = resolve; });
    },
  }) } , /** 设备端确认已经开始监听本轮事件。 */ shell: async () => Buffer.from(token) };
  const attachments = [];
  const testInfo = {
    /** 记录失败时仍保留的采集元数据。
     * @param name - 附件名称。
     */
    attach: async name => { attachments.push(name); },
  };
  await assert.rejects(capturePredictionResult(device, '预测结果', testInfo, [], async () => {
    order.push('发送事件');
    finish([]);
    return '+10';
  }), /提示可见时必须采集至少两帧真实屏幕/);
  assert.deepEqual(order, ['开始采集', '发送事件']);
  assert.deepEqual(attachments, ['预测结果-capture-window', '预测结果-frames']);
});

test('预测结果金额与回放事件不一致时拒绝截图', async () => {
  const marker = { text: '-10', bounds: { x: 170, y: 560, width: 380, height: 160 } };
  const frames = [0, 300].map(capturedAt => ({ before: marker, after: marker, panel: null,
    capturedAt, png: '' }));
  let finish, token;
  const device = { _connection: { /** 返回固定结果帧。 */ toImpl: () => ({
    /** 采集在事件发生后返回。
     * @param _method - 原生方法。
     * @param parameters - 当前采集身份。
     */ _send: (_method, parameters) => { token = parameters.readyToken; return new Promise(resolve => { finish = resolve; }); },
  }) }, /** 当前设备的就绪标记。 */ shell: async () => Buffer.from(token) };
  const testInfo = { /** 接受采集元数据。 */ attach: async () => {} };
  await assert.rejects(capturePredictionResult(device, '预测结果', testInfo, [], async () => { finish(frames); return '+10'; }),
    /预测结果金额必须与回放事件一致/);
});

/** 仅替换原生帧输入，沿用生产提示验证与稳定性选择。
 * @param frames - 采集器返回的节点和原始 PNG。
 */
function toastFrames(frames) {
  const attachments = [];
  const device = { _connection: { /** 返回本次采集器。 */ toImpl: () => ({
    /** 返回固定的原始采集输入。 */ _send: async () => frames,
  }) } };
  const images = new Map();
  const info = { /** 保存附件名称及内容以验证原始失败帧未被丢弃。
     * @param name - 附件名称。
     * @param attachment - 附件内容。
     */
    attach: async (name, attachment) => { attachments.push(name); images.set(name, attachment.body); },
  };
  return { attachments, images, /** 执行真实提示验证。 */ run: () => captureToast(device, '提示', info, [], '40') };
}

const toast = { res: 'toastText1', text: 'Minimum Raise Is 40',
  bounds: { x: 80, y: 121, width: 570, height: 33 } };
const png = PNG.sync.write(new PNG({ width: 8, height: 8 })).toString('base64');
const metadata = readFileSync(new URL('./fixtures/toast-entry/frames.json', import.meta.url));

test('提示入场时面板尚未进入控件树的移动帧保留原图，但不能充当稳定相位', async () => {
  assert.equal(createHash('sha256').update(metadata).digest('hex'),
    'cf0fabee0ba58f5faa9f5e817802ee279b1d10affbe36f77232e71ec29fe3d18');
  // 沿用原始首败节点元数据；小 PNG 仅是测试像素，不冒充缺失的真实入场位图。
  const [moving, visible] = JSON.parse(metadata).slice(0, 2).map(frame => ({ ...frame, png }));
  const probe = toastFrames([moving, visible]);
  await assert.rejects(probe.run(), /必须连续稳定至少 250 毫秒/);
  assert.ok(probe.attachments.includes('提示-frame-0-original'));
  assert.equal(probe.attachments.includes('提示-frame-0-masks'), false);
});

test('位置已稳定却没有前景面板时仍拒绝，不能通过跳过面板检查接受错误提示', async () => {
  const frames = [0, 300].map(capturedAt => ({ before: toast, after: toast, panel: null, capturedAt, png }));
  await assert.rejects(toastFrames(frames).run(), /提示面板不能被背景遮罩覆盖/);
});

const exitMetadata = readFileSync(new URL('./fixtures/toast-exit/frames.json', import.meta.url));

test('提示退场坐标变化时，即使像素差异在比较容差内，也不能覆盖之前的稳定画面', async () => {
  assert.equal(createHash('sha256').update(exitMetadata).digest('hex'),
    '84675bf563fbc35ecccd8b54c68fbc4d2d526688ae4d0e8165ee375fc9448a13');
  const picture = new PNG({ width: 40, height: 40 });
  picture.data.fill(255);
  const stable = PNG.sync.write(picture);
  picture.data.fill(0, 0, 3);
  const exiting = PNG.sync.write(picture);
  const frames = JSON.parse(exitMetadata).map((frame, index, all) => ({
    ...frame, png: (index === all.length - 1 ? exiting : stable).toString('base64')
  }));
  const probe = toastFrames(frames);
  // Node 单元测试没有 Playwright 截图基准上下文；在断言前捕获真实选择流程的输出。
  await assert.rejects(probe.run(), /toMatchSnapshot/);
  assert.deepEqual(probe.images.get('提示'), stable);
});
