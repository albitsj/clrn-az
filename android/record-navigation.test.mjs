import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { reopenRecords } = require('./record-navigation.ts');
const bounds = { x: 22, y: 82, width: 60, height: 60 };

/** 模拟 50909164456 首败中的详情退场和仍在进行的列表导航。
 * @param initial - 退场后可见的列表或空态控件。
 */
function recordDevice(initial) {
  const moves = [];
  let screen = 'replay-exiting';
  /** 列表挂载先于详情彻底退场。
   * @param selector - 原生控件条件。
   */
  const wait = async selector => {
    const { res } = selector;
    if (res instanceof RegExp && res.test(initial)) {
      moves.push('列表恢复');
      screen = 'list-mounting';
      return;
    }
    if (res === 'game-record') assert.equal(screen, 'settings', '返回键必须在列表恢复后发送');
    else if (res === 'my-game-record-list') assert.equal(screen, 'reopened');
    else assert.fail(`未登记的控件 ${res}`);
  };
  /** 首次读取仍可见的详情，下一次查询才确认退场结束。
   * @param selector - 原生控件条件。
   */
  const info = async selector => {
    const { res } = selector;
    if (res === 'game-record') return { bounds };
    if (res === 'no-replay-text' && screen === 'list-mounting') {
      moves.push('详情退场');
      screen = 'list';
      return { bounds };
    }
    throw new Error('UiObjectNotFoundException');
  };
  const device = { wait, info, input: {
    /** 详情退场期间过早的系统返回不会离开列表。
     * @param key - 系统返回键。
     */
    press: async key => {
      assert.equal(key, 'Back');
      moves.push('系统返回');
      if (screen === 'list') screen = 'settings';
    },
    /** 真实设置页入口被点击后才打开新列表。 */
    tap: async () => {
      assert.equal(screen, 'settings');
      moves.push('重新打开');
      screen = 'reopened';
    },
  } };
  return { device, moves };
}

for (const initial of ['my-game-record-list', 'no-records-text']) {
  test(`战绩重新打开前须等待详情退场后的 ${initial}`, async () => {
    const { device, moves } = recordDevice(initial);
    await reopenRecords(device);
    assert.deepEqual(moves, ['列表恢复', '详情退场', '系统返回', '重新打开']);
  });
}
