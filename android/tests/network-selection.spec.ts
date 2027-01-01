import { englishGroup } from './support/selection';
import { readFileSync } from 'node:fs';
import { test, expect, type TestInfo } from '@playwright/test';
import type { AndroidDevice } from 'playwright';
import { adb, applicationId, artifacts, launchApplication, waitForStagingNotice } from '../device';
import { dismissKeyboard } from '../keyboard';
import { signIn } from '../navigation';
import { withAndroidProxy } from '../proxy';
import { captureDeviceFailure, closeDevice } from './support/lifecycle';
import { waitForNetworkSelection, type Selection } from '../network-selection-check';
import { assertNativeProbeFailure, assertNativeSelection, parseConnectionEvent, type NativeConnectionEvent } from '../connection-diagnostic-log';

/** 仅从本次安装启动的应用进程读取结构化日志，拒绝旧构建或其他进程的消息。 */
function readNativeEvents(): NativeConnectionEvent[] {
  const { versionName, buildNumber } = JSON.parse(readFileSync(`${artifacts}/build-info.json`, 'utf8'));
  const pid = adb('shell', 'pidof', '-s', applicationId).trim();
  if (!/^\d+$/.test(pid)) throw new Error('当前 Android 测试应用进程不可用');
  return adb('logcat', '-d', '--pid', pid, '-v', 'raw', 'ReactNativeJS:I', '*:S').split('\n').flatMap(line => {
    const event = parseConnectionEvent(line, 'android', `${versionName}+${buildNumber}`);
    return event ? [event] : [];
  });
}

/**
 * 成功和失败都保留本次设备事件，公开文件里不会写入原始 logcat。
 * @param info - 当前原生用例报告。
 * @param events - 最近一次采集的脱敏事件。
 */
async function attachNativeEvents(info: TestInfo, events: NativeConnectionEvent[]): Promise<void> {
  await info.attach('android-application-connection-diagnostics', {
    body: JSON.stringify(events), contentType: 'application/json',
  });
}

/**
 * 原生操作失败时补采可用日志。设备此时可能已经退出，保留原始失败。
 * @param device - 已经启动的原生测试设备。
 * @param observed - 失败前已经采集的事件。
 */
function readAvailableNativeEvents(device: AndroidDevice | undefined, observed: NativeConnectionEvent[]): NativeConnectionEvent[] {
  if (!device) return observed;
  try { return readNativeEvents(); } catch { return observed; }
}

// 两个异常模式独立冷启动同一固定 APK；正常视觉和登录不启用它们。
test.describe('Android native network selection', () => {
  test.describe.configure({ retries: 0 });
  for (const scene of ['network-64-unavailable', 'network-without-64'] as const) {
    test(scene, async ({}, testInfo) => {
      test.skip(!englishGroup('guest'), '在英文游客任务验证原生客户端选线');
      await withAndroidProxy(async proxy => {
        let device: AndroidDevice | undefined;
        let nativeEvents: NativeConnectionEvent[] = [];
        try {
          device = await launchApplication();
          await waitForStagingNotice(device);
          await device.fill({ res: 'staging-confirmation-input' }, 'CONFIRM');
          await dismissKeyboard(device);
          await device.tap({ res: 'confirm-button' });
          // 不点击初始化错误的 RETRY；要求本次初始化直接完成。
          await device.wait({ res: 'settings-tab' }, { timeout: 120_000 });
          await testInfo.attach('initialized-hall', { body: await device.screenshot(), contentType: 'image/png' });
          await signIn(device);
          await waitForNetworkSelection(
            /** 每次从本轮代理读取最新事件，不复用失败时的旧快照。 */
            () => proxy.command<Selection>('android/network-selection'), scene);
          await expect(/** 要求实测设备日志自身记录有因果顺序的选线轮次。 */ () => {
            nativeEvents = readNativeEvents();
            assertNativeSelection(nativeEvents);
            if (scene === 'network-64-unavailable') assertNativeProbeFailure(nativeEvents, 'http');
          }).toPass({ timeout: 10_000 });
        } catch (error) {
          nativeEvents = readAvailableNativeEvents(device, nativeEvents);
          await captureDeviceFailure(device, testInfo);
          throw error;
        } finally {
          try {
            await testInfo.attach('network-selection', {
              body: JSON.stringify({ scene, ...await proxy.command<Selection>('android/network-selection') }),
              contentType: 'application/json',
            });
            await attachNativeEvents(testInfo, nativeEvents);
            await testInfo.attach('build-info', { path: `${artifacts}/build-info.json`, contentType: 'application/json' });
          } finally { await closeDevice(device); }
        }
      }, scene);
    });
  }
});
