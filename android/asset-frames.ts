import { setTimeout } from 'node:timers/promises';
import { sampleNativeFrames, type NativeRegionFrame, type SamplingConnection } from './native-sampling';
import { motionParts } from './motion-regions';
import type { ScreenshotBounds } from './screenshot';

export type NativeAssetFrame = { capturedAt: number; png: string };
export type AssetSamples = NativeAssetFrame[] | NativeRegionFrame[];
type Capture = { name: string; region: ScreenshotBounds; flightRegion?: ScreenshotBounds; trigger: () => Promise<unknown> };
type Collected = { samples: AssetSamples; receiver: Buffer[]; flight: Buffer[]; lastImage?: Buffer };

/** 仅对已出现飞行相位漏采的素材使用高密度双区域采样。
 * @param name - 本轮素材名称。
 */
export function denseFlightAsset(name: string): boolean {
  return ['texas-prop-beer', 'zhajinhua-prop-beer', 'texas-prop-tea', 'zhajinhua-prop-water'].includes(name);
}

/** 同一次真实消息采集接收者与飞行区域，保留完整原始采样。
 * @param implementation - 独占原生驱动连接。
 * @param context - 原素材名称、比较区域和真实消息触发器。
 */
export async function collectAssetFrames(implementation: SamplingConnection, context: Capture): Promise<Collected> {
  if (denseFlightAsset(context.name) && context.flightRegion) {
    const frames = await sampleNativeFrames<NativeRegionFrame>(implementation, {
      name: context.name, method: 'assetFrames', params: { regions: [context.region, context.flightRegion] },
      timeoutMs: 60_000, trigger: context.trigger,
    });
    const receiver = frames.map(frame => Buffer.from(frame.regions[0], 'base64'));
    return { samples: frames, receiver, flight: frames.map(frame => Buffer.from(frame.regions[1], 'base64')),
      lastImage: receiver.at(-1) };
  }
  return collectMotionFrames(implementation, context);
}

/** 既有整屏运动采样仍使用原时间窗和延迟，裁切保持同一原始画面。
 * @param implementation - 独占原生驱动连接。
 * @param context - 原素材名称、比较区域和真实消息触发器。
 */
async function collectMotionFrames(implementation: SamplingConnection, context: Capture): Promise<Collected> {
  const pending = implementation._send('motionFrames');
  await setTimeout(300);
  await context.trigger();
  const frames = await pending as NativeAssetFrame[];
  const screens = frames.map(frame => Buffer.from(frame.png, 'base64'));
  const receiver = cropRegion(screens, context.region);
  const flight = context.flightRegion ? cropRegion(screens, context.flightRegion) : [];
  return { samples: frames, receiver, flight, lastImage: screens.at(-1) };
}

/** 保留既有整屏裁切方式，每个区域独立从真实屏幕读取。
 * @param screens - 同次实际采集的完整屏幕。
 * @param region - 原比较区域。
 */
function cropRegion(screens: Buffer[], region: ScreenshotBounds): Buffer[] {
  return screens.map(screen => motionParts(screen, [region]).regions[0]);
}
