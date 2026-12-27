import { expect } from '@playwright/test';
import { REPLAY_PLAYER_IDS } from '../e2e/helpers/game-scenes';
import { adb } from './device';
import type { TransientTrigger } from './game-capture';
import { flattenNodes, gameGone, gameNodes, gameReady, gameSemanticText, gameTap, gameTapTarget } from './game-controls';
import { closeGameMask } from './game-pregame';
import { gameTapText, restoreTexas, texasEvents, type TexasContext } from './texas-support';

/**
 * 与 Web 共用十三个操作分支，实际点击、拖动原生控件并检查结果。
 * @param context - 当前真实房间、连接与共用顺序截图入口。
 */
export async function texasControlVariants(context: TexasContext): Promise<void> {
  const { device, capture } = context;
  await restoreTexas(context, 'check');
  await gameReady(device, 'texas-holdem-operation-button-check');
  await capture('check');
  await restoreTexas(context, 'all-in-only');
  await gameReady(device, 'texas-holdem-operation-button-all_in');
  await gameGone(device, 'texas-holdem-operation-button-call');
  await capture('all_in_only');
  await restoreTexas(context, 'all-in-call');
  await gameReady(device, 'texas-holdem-operation-button-all_in');
  await gameReady(device, 'texas-holdem-operation-button-call');
  await capture('all_in_call');
  await restoreTexas(context, 'shortcut-blinds');
  await gameReady(device, 'texas-holdem-shortcut-raise-button-double_big_blind');
  expect((await gameNodes(device)).filter(node => node.res?.startsWith('texas-holdem-shortcut-raise-button-')
    && !node.res.endsWith('group'))).toHaveLength(4);
  await capture('shortcut_blinds');
  await restoreTexas(context, 'shortcut-disabled');
  expect((await gameReady(device, 'texas-holdem-shortcut-raise-button-half_pot')).enabled).toBe(false);
  await capture('shortcut_disabled');
  // 直接恢复对手回合，避免本人异步开始计时与紧随其后的 switch_player 相互覆盖。
  await restoreTexas(context, 'standard', 'river', true);
  await gameReady(device, `texas-holdem-player-container-${REPLAY_PLAYER_IDS[0]}-operating`);
  await expect.poll(async () => {
    const self = (await gameNodes(device)).find(node => node.res === `texas-holdem-player-container-${context.self}`);
    return self && gameSemanticText(self, 'texas-holdem-bet-amount-text') === '20'
      && flattenNodes(self).some(node => node.res === 'texas-holdem-player-action-call');
  }, { timeout: 30_000 }).toBe(true);
  await texasEvents(context, 'opponent-turn');
  await gameGone(device, 'texas-holdem-operation-button-raise');
  await expect.poll(async () => (await gameNodes(device)).some(node => /看或弃|看或棄|Check\/Fold/.test(node.text || ''))).toBe(true);
  await capture('auto_buttons');
  for (const [state, label] of [
    ['auto_fold_selected', /看或弃|看或棄|Check\/Fold/],
    ['auto_call_selected', /一跟到底|Any Call/],
    ['auto_check_selected', /自动看|自動看|^Check$/],
  ] as const) {
    await gameTapText(device, label);
    await capture(state);
  }
  await restoreTexas(context);
  await gameTap(device, 'texas-holdem-operation-button-raise');
  const track = (await gameReady(device, 'raise-bet-slider')).bounds;
  const thumb = (await gameReady(device, 'sliderThumb')).bounds;
  const x = Math.round(thumb.x + thumb.width / 2);
  // 原生手势接管会消耗最初的移动距离；越过轨道顶部，确保真正抵达最大值。
  adb('shell', 'input', 'swipe', String(x), String(Math.round(thumb.y + thumb.height / 2)),
    String(x), String(Math.max(1, Math.round(track.y - track.height / 2))), '1000');
  await gameReady(device, 'raise-bet-display-text', '1000');
  await gameReady(device, 'raise-bet-all-in-button');
  await capture('raise_maximum');
  const topThumb = (await gameReady(device, 'sliderThumb')).bounds;
  const startY = Math.round(topThumb.y + topThumb.height / 2);
  let endY = startY;
  adb('shell', 'input', 'motionevent', 'DOWN', String(x), String(startY));
  try {
    // 与 Web 一样分步拖动，移动到轨道中部后再等待辅助文字可见。
    const heldTrack = (await gameReady(device, 'raise-bet-slider')).bounds;
    const targetY = Math.round(heldTrack.y + heldTrack.height / 2);
    for (let step = 1; step <= 8; step++) {
      endY = Math.round(startY + (targetY - startY) * step / 8);
      adb('shell', 'input', 'motionevent', 'MOVE', String(x), String(endY));
    }
    await gameReady(device, 'raise-bet-assist-text', '520');
    await gameReady(device, 'raise-bet-display-text', '520');
    await capture('raise_dragging');
  } finally { adb('shell', 'input', 'motionevent', 'UP', String(x), String(endY)); }
  await gameTap(device, 'raise-bet-cancel-button');
  await captureAccurateRaiseInput(context);
}

/** 保留精确加注逐位输入、退格及最小金额错误断言。
 * @param context - 当前真实房间。
 */
async function captureAccurateRaiseInput(context: TexasContext): Promise<void> {
  const { device, capture } = context;
  await gameTap(device, 'texas-holdem-operation-accurate-bet-button');
  for (const digit of [1, 2, 3]) await gameTap(device, `texas-holdem-operation-accurate-bet-number-button-${digit}`);
  await gameReady(device, 'accurate-bet-value-text', '123');
  await capture('accurate_raise_value');
  for (let index = 0; index < 3; index++) await gameTap(device, 'texas-holdem-operation-accurate-bet-backspace-button');
  await gameTap(device, 'texas-holdem-operation-accurate-bet-number-button-1');
  await gameReady(device, 'accurate-bet-value-text', '1');
  await capture('accurate_raise_minimum_error', [], accurateRaiseConfirm(device));
  await closeGameMask(device, 'accurate-bet-popup-container');
}

/** 在背景检查完成后读取仍稳定的确认按钮。
 * @param device - 当前原生设备。
 */
function accurateRaiseConfirm(device: TexasContext['device']): TransientTrigger {
  return {
    expectedText: '40',
    /** 采集期间原生驱动正忙，使用刚确认的真实按钮坐标经 ADB 触发。 */
    async prepareForSampler() {
      const { bounds } = await gameTapTarget(device, 'texas-holdem-operation-accurate-bet-confirm-button');
      const x = String(Math.round(bounds.x + bounds.width / 2));
      const y = String(Math.round(bounds.y + bounds.height / 2));
      /** 设备就绪后只点击一次，并保留最小金额断言。 */
      return async () => { adb('shell', 'input', 'tap', x, y); };
    },
  };
}
