/** 定向验证 Android 带入通知错误、重试中的交互和保留数据的刷新重试。 */
import { expect, test } from '@playwright/test';
import type { AndroidDevice } from 'playwright';
import type { Mitmproxy } from '../../e2e/helpers/mitmproxy-client';
import { adb, artifacts, launchApplication, waitForHall } from '../device';
import { selectLanguage, signIn, tap } from '../navigation';
import { waitAbsent } from '../native-state';
import { withAndroidProxy } from '../proxy';
import { captureDeviceFailure, closeDevice } from './support/lifecycle';
import { androidLocale } from './support/selection';

type Tab = 'pending' | 'processed';
type Mode = 'off' | 'fail' | 'hold-failure' | 'empty' | 'processed';
type Status = { requests: Record<Tab, number> };
const control = 'android/buy-in-message-retry';
const retry = { res: 'buy-in-load-retry-button' };
const fullError = { res: 'buy-in-load-error-full' };
const compactError = { res: 'buy-in-load-error-compact' };

/**
 * 仅控制本轮代理的指定标签。
 * @param proxy - 专用原生代理。
 * @param tab - 带入通知的待处理或已处理标签。
 * @param mode - 该标签后续请求的结果。
 */
function configure(proxy: Mitmproxy, tab: Tab, mode: Mode): Promise<Status> {
  return proxy.command<Status>(control, { tab, mode });
}

/**
 * 证明禁用状态的实体按键被再次触碰后未发出第二次请求，放行后恢复重试。
 * @param device - 当前已登录的 Android 模拟器。
 * @param proxy - 专用原生代理。
 */
async function verifyPendingRetry(device: AndroidDevice, proxy: Mitmproxy): Promise<void> {
  const notification = await configure(proxy, 'pending', 'empty');
  await tap(device, 'message-tab');
  await expect.poll(async () => (await proxy.command<Status>(control)).requests.pending)
    .toBeGreaterThan(notification.requests.pending);
  // 消息页也读取未处理列表，先确认这次成功空列表，再隔离通知页本身的首次加载。
  const initial = await configure(proxy, 'pending', 'fail');
  await tap(device, 'message-notification-item-buy-in');
  await device.wait(fullError);
  await waitAbsent(device, { res: 'empty-page-text' });
  const inFlight = await configure(proxy, 'pending', 'hold-failure');
  expect(inFlight.requests.pending).toBeGreaterThan(initial.requests.pending);
  await device.tap(retry);
  await expect.poll(async () => (await device.info(retry)).enabled).toBe(false);
  const { x, y, width, height } = (await device.info(retry)).bounds;
  await device.input.tap({ x: x + width / 2, y: y + height / 2 });
  const failed = await configure(proxy, 'pending', 'fail');
  expect(failed.requests.pending).toBe(inFlight.requests.pending + 1);
  await device.wait(fullError);
  await expect.poll(async () => (await device.info(retry)).enabled).toBe(true);

  await configure(proxy, 'pending', 'empty');
  await device.tap(retry);
  await device.wait({ res: 'empty-page-text' });
  await waitAbsent(device, fullError);
  expect((await proxy.command<Status>(control)).requests.pending).toBe(failed.requests.pending + 1);
}

/**
 * 已处理列表先展示失败，再带数据恢复，并通过真实下拉刷新触发紧凑状态。
 * @param device - 当前已登录的 Android 模拟器。
 * @param proxy - 专用原生代理。
 */
async function verifyProcessedRefresh(device: AndroidDevice, proxy: Mitmproxy): Promise<void> {
  const applicant = { res: 'applicant-nickname-text', text: '带入验收玩家' };
  await configure(proxy, 'processed', 'fail');
  await tap(device, 'buy-in-processed-tab');
  await device.wait(fullError);
  await configure(proxy, 'processed', 'processed');
  await device.tap(retry);
  await device.wait(applicant);
  const refresh = await configure(proxy, 'processed', 'fail');
  const { bounds: listBounds } = await device.info({ res: 'game-buy-in-application-list' });
  const { bounds: rowBounds } = await device.info({ res: 'game-buy-in-application-item' });
  // 下拉从实际第一条记录开始，避免手势落在不足一屏时列表下方的空白。
  const horizontal = String(Math.round(rowBounds.x + rowBounds.width / 2));
  const from = String(Math.round(rowBounds.y + rowBounds.height / 4));
  const to = String(Math.round(listBounds.y + listBounds.height * 0.85));
  adb('shell', 'input', 'swipe', horizontal, from, horizontal, to, '600');
  await expect.poll(async () => (await proxy.command<Status>(control)).requests.processed,
    { message: '从已显示的数据行下拉后应实际发出一次首页刷新请求' })
    .toBe(refresh.requests.processed + 1);
  await device.wait(compactError);
  await device.wait(applicant);
  const recovery = await configure(proxy, 'processed', 'processed');
  expect(recovery.requests.processed).toBe(refresh.requests.processed + 1);
  await device.tap(retry);
  await waitAbsent(device, compactError);
  await device.wait(applicant);
  expect((await proxy.command<Status>(control)).requests.processed).toBe(recovery.requests.processed + 1);
}

// 手动使用已含 feature 的构建，原有默认比较任务继续验证对应旧构建的基准。
if (process.env.ANDROID_FILTER?.includes('MESSAGE-7604')) {
  test('MESSAGE-7604 带入通知网络失败与重试', async ({}, testInfo) => {
    test.setTimeout(360_000);
    await withAndroidProxy(async proxy => {
      let device: AndroidDevice | undefined;
      try {
        device = await launchApplication();
        await waitForHall(device);
        await selectLanguage(device, androidLocale());
        await signIn(device);
        await verifyPendingRetry(device, proxy);
        await verifyProcessedRefresh(device, proxy);
      } catch (error) {
        await captureDeviceFailure(device, testInfo);
        throw error;
      } finally {
        try {
          const status = await proxy.command<Status>(control);
          await testInfo.attach('buy-in-request-counts', {
            body: JSON.stringify(status.requests), contentType: 'application/json',
          });
          await configure(proxy, 'pending', 'off');
          await configure(proxy, 'processed', 'off');
          await testInfo.attach('build-info', { path: `${artifacts}/build-info.json`, contentType: 'application/json' });
        } finally {
          await closeDevice(device);
        }
      }
    });
  });
}
