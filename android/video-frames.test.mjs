import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { loadGameFlow } from './game-flow-fixture.mjs';

const require = createRequire(import.meta.url);
const { decodeSourceFrames } = require('./video-frames.ts');

/** 用外部进程和文件边界替身运行生产录屏器，验证失败时的原片保留顺序。
 * @param options - 可注入触发、解码、拉取、报告和清理错误。
 */
function recording(options = {}) {
  const events = [];
  const recorder = new EventEmitter();
  recorder.stderr = new EventEmitter();
  recorder.exitCode = null;
  recorder.killed = false;
  /** 模拟 SIGINT 后录屏关闭，finished 可能拒绝。
   * @param signal - 结束信号。
   */
  recorder.kill = signal => {
    events.push(signal);
    recorder.killed = true;
    recorder.exitCode = 130;
    recorder.emit('close', 130);
  };
  const { recordNativeVideoFrames } = loadGameFlow('./video-frames.ts', {
    'node:child_process': {
      /** 模拟启动真实录屏命令。
       * @param program - 进程名。
       * @param args - 包含 screenrecord 的命令参数。
       */
      spawn: (program, args) => { events.push([program, ...args]); return recorder; },
      /** 模拟录屏解码边界。
       * @param program - 必须使用 ffmpeg。
       */
      execFileSync: program => { events.push(program); if (options.decodeFailure) throw options.decodeFailure; },
    },
    'node:fs': {
      /** 不需要建立实际目录。 */ mkdirSync: () => {},
      /** 返回足够的真实录屏帧路径。 */ readdirSync: () => Array.from({ length: 20 }, (_, i) => `frame-${i}.png`),
      /** 返回解码帧字节。 */ readFileSync: () => Buffer.from('frame'),
    },
    'node:path': { default: path },
    'node:timers/promises': { /** 模拟一秒预热已完成。 */ setTimeout: async () => { events.push('warmup'); } },
    './device': {
      /** 记录拉取和删除的顺序，支持独立故障。
       * @param args - ADB 参数。
       */
      adb: (...args) => {
        events.push(args);
        if (args[0] === 'pull' && options.pullFailure) throw new Error('pull unavailable');
        if (args[0] === 'shell' && options.cleanupFailure) throw new Error('cleanup unavailable');
      },
    },
  });
  return { events,
    /** 在隔离的模拟器编号下执行录屏函数并恢复环境。 */
    run: async () => {
      const previous = process.env.ANDROID_SERIAL;
      process.env.ANDROID_SERIAL = 'emulator-6666';
      try {
        return await recordNativeVideoFrames('rule-enter', { x: 130, y: 330, width: 460, height: 610 },
          async () => {
            events.push('trigger');
            if (options.triggerFailure) throw options.triggerFailure;
            recorder.exitCode = 0;
            recorder.emit('close', 0);
          }, { /** 报告原始视频必须发生在删除设备文件之前。
           * @param name - 视频附件名称。
           * @param data - 原始视频路径及类型。
           */
            attach: async (name, data) => {
              events.push(['attach', name, data.contentType]);
              if (options.attachFailure) throw new Error('attachment unavailable');
            },
          });
      } finally {
        if (previous === undefined) delete process.env.ANDROID_SERIAL;
        else process.env.ANDROID_SERIAL = previous;
      }
    },
  };
}

test('原生录屏先预热，再单次点击，保存原片和解码帧后清理', async () => {
  const scene = recording();
  assert.equal((await scene.run()).length, 20);
  assert.deepEqual(scene.events.slice(1, 3), ['warmup', 'trigger']);
  assert.equal(scene.events.filter(event => event === 'trigger').length, 1);
  assert.equal(scene.events.includes('SIGINT'), false);
  assert.deepEqual(scene.events.at(-1).slice(0, 3), ['shell', 'rm', '-f']);
  assert.ok(scene.events.findIndex(event => event[0] === 'attach') < scene.events.indexOf('ffmpeg'));
});

test('触发失败时先结束录制并附加原片，再删除设备文件，抛出同一原始错误', async () => {
  const failure = new Error('rule target moved during recording setup');
  const scene = recording({ triggerFailure: failure });
  await assert.rejects(scene.run(), error => error === failure);
  assert.deepEqual(scene.events.slice(1, 4), ['warmup', 'trigger', 'SIGINT']);
  assert.deepEqual(scene.events.slice(4).map(event => event[0]), ['pull', 'attach', 'shell']);
  assert.equal(scene.events.includes('ffmpeg'), false);
});

for (const fault of ['pullFailure', 'attachFailure', 'cleanupFailure']) {
  test(`触发失败后的 ${fault} 不能覆盖原错误或跳过清理`, async () => {
    const failure = new Error('first trigger failure');
    const scene = recording({ triggerFailure: failure, [fault]: true });
    await assert.rejects(scene.run(), error => error === failure);
    assert.equal(scene.events.at(-1)[0], 'shell');
    assert.equal(scene.events.filter(event => event === 'trigger').length, 1);
  });
}

test('解码失败时原片已经保存，不重复附加或覆盖解码错误', async () => {
  const failure = new Error('ffmpeg failed');
  const scene = recording({ decodeFailure: failure, cleanupFailure: true });
  await assert.rejects(scene.run(), error => error === failure);
  assert.equal(scene.events.filter(event => event[0] === 'attach').length, 1);
  assert.equal(scene.events.filter(event => event[0] === 'pull').length, 1);
});

test('按源帧时间解码，保留落在同一个 30fps 取样间隔的短相位', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'clrn-video-pts-'));
  const video = path.join(directory, 'variable-frame-rate.mp4');
  const output = path.join(directory, 'frames');
  const region = { x: 360, y: 1054, width: 137, height: 102 };
  try {
    mkdirSync(output);
    // 合成片段只测试解码：红帧位于 520ms，紧邻 510ms 和 530ms 的黑帧。
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:size=240x426:duration=2.2:rate=100',
      '-vf', "drawbox=x=0:y=0:w=240:h=426:color=red:t=fill:enable='eq(n,52)',select='not(mod(n,10))+between(n,51,53)'",
      '-vsync', '0', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video]);
    const frames = decodeSourceFrames(video, output, region);
    assert.equal(frames.length, 25);
    assert.deepEqual(frames.slice(5, 9).map(frame => frame.capturedAt), [500, 510, 520, 530]);
    const image = PNG.sync.read(frames[7].png);
    assert.deepEqual([image.width, image.height], [137, 102]);
    assert.ok(image.data[0] > 200 && image.data[1] < 20 && image.data[2] < 20);
    assert.ok(PNG.sync.read(frames[6].png).data[0] < 20);
    assert.ok(PNG.sync.read(frames[8].png).data[0] < 20);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
