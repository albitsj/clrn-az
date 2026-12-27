import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { assetFrameCommand } from './asset-driver.mjs';

// 固定官方驱动源码；改进控件查询与真实截图采集，不修改被测 APK、绘制或游戏时钟。
const revision = '39e3553a4f283a41134d75d7e404484bd9e6865a';
const checkout = path.resolve(process.argv[2] || '.ttyctl/playwright-driver-source');
const actual = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
if (actual !== revision) throw new Error('原生驱动必须从固定的官方 Playwright 1.61.1 提交构建。');
const directory = path.join(checkout, 'packages/playwright-core/src/server/android/driver');
const java = path.join(directory, 'app/src/androidTest/java/com/microsoft/playwright/androiddriver/InstrumentedTest.java');
// 每次从 Git 读取原文，重复构建也不会叠加补丁。
const source = execFileSync('git', ['show', `${revision}:packages/playwright-core/src/server/android/driver/app/src/androidTest/java/com/microsoft/playwright/androiddriver/InstrumentedTest.java`],
  { cwd: checkout, encoding: 'utf8' });
if (createHash('sha256').update(source).digest('hex') !== '289f2df123807de9382c86b205c62cf6fe4b03bad28ff46dd129d5664fb8fa2a') {
  throw new Error('官方驱动源码校验失败。');
}
const patched = source
  .replace('UiDevice device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation());',
    'androidx.test.uiautomator.Configurator.getInstance().setWaitForIdleTimeout(100);\n    UiDevice device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation());')
  .replace('for (int i = 0; i < node.getChildCount(); ++i)\n      children.put(serializeA11yNode(node.getChild(i)));',
    'for (int i = 0; i < node.getChildCount(); ++i) {\n      AccessibilityNodeInfo child = node.getChild(i);\n      if (child != null) children.put(serializeA11yNode(child));\n    }')
  .replace('private static JSONObject tree(UiDevice device)', `
  private static boolean visibleToastMarker(AccessibilityNodeInfo node, Rect viewport) {
    if (node == null || !"toastText1".equals(node.getViewIdResourceName()) || !node.isVisibleToUser()) return false;
    Rect bounds = new Rect();
    node.getBoundsInScreen(bounds);
    return !bounds.isEmpty() && Rect.intersects(bounds, viewport);
  }

  // 短时提示只查询当前节点，避免前后断言重复序列化整棵牌桌树而错过提示。
  private static JSONObject marker(AccessibilityNodeInfo node, String resource) throws JSONException {
    if (node == null) return null;
    if (resource.equals(node.getViewIdResourceName())) {
      Rect bounds = new Rect();
      node.getBoundsInScreen(bounds);
      if (!bounds.isEmpty()) return info(node);
    }
    // 浮层位于绘制树末尾；从前景向背景遍历，避免提示查询逐个跨进程读取整张牌桌。
    for (int index = node.getChildCount() - 1; index >= 0; index--) {
      JSONObject found = marker(node.getChild(index), resource);
      if (found != null) return found;
    }
    return null;
  }

  // 刷新已定位的提示。首次定位或节点失效时，在活跃窗口内一次按预期文字查询。
  private static AccessibilityNodeInfo liveToast(AccessibilityNodeInfo root, AccessibilityNodeInfo previous,
      Rect viewport, String expectedText) {
    if (root == null) return null;
    if (refreshVisibleToast(previous, root, viewport, expectedText)) return previous;
    AccessibilityNodeInfo found = null;
    for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(expectedText)) {
      if (found != null && found.equals(node)) continue;
      if (!visibleToastMarker(node, viewport) || !refreshVisibleToast(node, root, viewport, expectedText)) continue;
      if (found != null) return null;
      found = node;
    }
    return found;
  }

  private static boolean refreshVisibleToast(AccessibilityNodeInfo node, AccessibilityNodeInfo root,
      Rect viewport, String expectedText) {
    if (node == null || node.getWindowId() != root.getWindowId()
        || !node.refresh() || !visibleToastMarker(node, viewport)) return false;
    CharSequence text = node.getText();
    return text != null && text.toString().contains(expectedText);
  }

  private static JSONObject tree(UiDevice device)`)
  .replace('case "tree":', `${assetFrameCommand}case "launchFrames":
              // 启动画面跨过系统 Splash；边截屏边编码，持续记录应用插画与测试版提示。
              JSONArray launchFrames = new JSONArray();
              long launchDeadline = android.os.SystemClock.uptimeMillis() + 10000;
              while (android.os.SystemClock.uptimeMillis() < launchDeadline && launchFrames.length() < 70) {
                android.graphics.Bitmap launchFrame = InstrumentationRegistry.getInstrumentation().getUiAutomation().takeScreenshot();
                if (launchFrame == null) throw new IllegalStateException("Native launch screenshot returned no bitmap");
                try {
                  java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
                  if (!launchFrame.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, bytes))
                    throw new IllegalStateException("Native launch PNG encoding failed");
                  launchFrames.put(new JSONObject().put("capturedAt", android.os.SystemClock.uptimeMillis())
                    .put("png", android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP)));
                } finally { launchFrame.recycle(); }
                android.os.SystemClock.sleep(20);
              }
              response.put("result", launchFrames);
              break;
            case "motionFrames":
              // 无须查询控件树，连续保存真实合成屏幕；JS 端在采样期间通过独立 ADB 点击。
              java.util.ArrayList<android.graphics.Bitmap> motionBitmaps = new java.util.ArrayList<>();
              JSONArray motionFrames = new JSONArray();
              long motionDeadline = android.os.SystemClock.uptimeMillis() + 3200;
              try {
              while (android.os.SystemClock.uptimeMillis() < motionDeadline && motionBitmaps.size() < 20) {
                  android.graphics.Bitmap motionFrame = InstrumentationRegistry.getInstrumentation().getUiAutomation().takeScreenshot();
                  if (motionFrame == null) throw new IllegalStateException("Native motion screenshot returned no bitmap");
                  motionBitmaps.add(motionFrame);
                  motionFrames.put(new JSONObject().put("capturedAt", android.os.SystemClock.uptimeMillis()));
                  android.os.SystemClock.sleep(45);
                }
                for (int index = 0; index < motionBitmaps.size(); index++) {
                  java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
                  if (!motionBitmaps.get(index).compress(android.graphics.Bitmap.CompressFormat.PNG, 100, bytes))
                    throw new IllegalStateException("Native motion PNG encoding failed");
                  motionFrames.getJSONObject(index).put("png", android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP));
                }
                response.put("result", motionFrames);
              } finally { for (android.graphics.Bitmap frame : motionBitmaps) frame.recycle(); }
              break;
            case "transientFrames":
              // 先采集真实位图，再压缩传输，避免 PNG 编码耗尽短时提示的显示时间。
              java.util.ArrayList<android.graphics.Bitmap> bitmaps = new java.util.ArrayList<>();
              JSONArray frames = new JSONArray();
              String resource = params.getString("resource");
              String toastExpectedText = params.optString("toastExpectedText", "").trim();
              boolean refreshToast = resource.equals("toastText1") && !toastExpectedText.isEmpty();
              android.app.UiAutomation automation = InstrumentationRegistry.getInstrumentation().getUiAutomation();
              Rect viewport = refreshToast ? new Rect(0, 0, device.getDisplayWidth(), device.getDisplayHeight()) : null;
              AccessibilityNodeInfo toastNode = null;
              String readyToken = params.getString("readyToken");
              android.util.Log.i("ClrnTransientReady", readyToken);
              long deadline = android.os.SystemClock.uptimeMillis() + 3000;
              long firstFrame = 0;
              int seenBefore = 0;
              int lostAfter = 0;
              try {
                while (android.os.SystemClock.uptimeMillis() < deadline && bitmaps.size() < 8) {
                  AccessibilityNodeInfo root = refreshToast ? automation.getRootInActiveWindow() : getRootA11yNode(device);
                  JSONObject before;
                  if (refreshToast) {
                    toastNode = liveToast(root, toastNode, viewport, toastExpectedText);
                    before = toastNode == null ? null : info(toastNode);
                  } else {
                    before = marker(root, resource);
                  }
                  if (before == null) {
                    if (!bitmaps.isEmpty()) break;
                    android.os.SystemClock.sleep(20);
                    continue;
                  }
                  seenBefore++;
                  JSONObject panel = marker(root, "toastTouchableContainer");
                  android.graphics.Bitmap frame = automation.takeScreenshot();
                  if (frame == null) throw new IllegalStateException("Native screenshot returned no bitmap");
                  long capturedAt = android.os.SystemClock.uptimeMillis();
                  JSONObject after;
                  if (refreshToast) {
                    toastNode = liveToast(automation.getRootInActiveWindow(), toastNode, viewport, toastExpectedText);
                    after = toastNode == null ? null : info(toastNode);
                  } else {
                    after = marker(getRootA11yNode(device), resource);
                  }
                  if (after == null) {
                    lostAfter++;
                    frame.recycle();
                    // 首个候选丢失不能充当稳定帧；已有有效帧时遇到间隔仍终止采集。
                    if (refreshToast && bitmaps.isEmpty()) continue;
                    break;
                  }
                  bitmaps.add(frame);
                  frames.put(new JSONObject().put("before", before).put("after", after)
                    .put("panel", panel).put("capturedAt", capturedAt));
                  if (firstFrame == 0) firstFrame = capturedAt;
                  if (capturedAt - firstFrame >= 900) break;
                  android.os.SystemClock.sleep(100);
                }
                for (int index = 0; index < bitmaps.size(); index++) {
                  java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
                  if (!bitmaps.get(index).compress(android.graphics.Bitmap.CompressFormat.PNG, 100, bytes))
                    throw new IllegalStateException("Native screenshot PNG encoding failed");
                  frames.getJSONObject(index).put("png", android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP));
                }
                response.put("result", frames);
              } finally {
                android.util.Log.i("ClrnTransientReady", readyToken + ":seen=" + seenBefore
                  + ",lostAfter=" + lostAfter + ",frames=" + frames.length());
                for (android.graphics.Bitmap frame : bitmaps) frame.recycle();
              }
              break;
            case "screen":
              android.graphics.Bitmap bitmap = InstrumentationRegistry.getInstrumentation().getUiAutomation().takeScreenshot();
              if (bitmap == null) throw new IllegalStateException("Native screenshot returned no bitmap");
              try {
                java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
                if (!bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, bytes))
                  throw new IllegalStateException("Native screenshot PNG encoding failed");
                response.put("result", android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP));
              } finally { bitmap.recycle(); }
              break;
            case "marker":
              JSONObject found = marker(getRootA11yNode(device), params.getString("resource"));
              response.put("result", found == null ? JSONObject.NULL : found);
              break;
            case "tree":`);
if (!['setWaitForIdleTimeout(100)', 'if (child != null)', 'case "marker":', 'case "screen":', 'case "transientFrames":', 'case "motionFrames":', 'case "launchFrames":', 'case "assetFrames":', 'case "panelFrames":']
  .every(fragment => patched.includes(fragment))) throw new Error('原生驱动补丁没有完整应用。');
writeFileSync(java, patched);
const gradle = path.join(directory, 'build.gradle');
writeFileSync(gradle, readFileSync(gradle, 'utf8').replaceAll('jcenter()', 'mavenCentral()'));
// GitHub runner 首次下载 Gradle 发行包时，官方 Wrapper 默认 10 秒读超时过短。
const wrapperProperties = path.join(directory, 'gradle/wrapper/gradle-wrapper.properties');
const properties = readFileSync(wrapperProperties, 'utf8');
writeFileSync(wrapperProperties, /^networkTimeout=/m.test(properties)
  ? properties.replace(/^networkTimeout=.*$/m, 'networkTimeout=120000')
  : `${properties.trimEnd()}\nnetworkTimeout=120000\n`);
execFileSync(path.join(directory, 'gradlew'), ['--no-daemon', ':app:assembleDebug', ':app:assembleAndroidTest'],
  { cwd: directory, stdio: 'inherit', timeout: 600_000 });
const output = path.resolve('.ttyctl/android-driver');
mkdirSync(output, { recursive: true });
copyFileSync(path.join(directory, 'app/build/outputs/apk/debug/app-debug.apk'), path.join(output, 'android-driver-target.apk'));
copyFileSync(path.join(directory, 'app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk'), path.join(output, 'android-driver.apk'));
writeFileSync(path.join(output, 'source.json'), JSON.stringify({ revision, patch: 12 }));
console.log('原生控件驱动已构建，应用画面和动画保持原样。');
