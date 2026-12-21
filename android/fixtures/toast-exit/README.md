# 短时提示退场元数据

`frames.json` 是 [运行 50879430363](https://github.com/albitsj/clrn-az/actions/runs/50879430363/job/157047211666)
中 texas/zh-Hant/other 的 `signed_in_texas_controls` retry0 附件
`zh-Hant-signed-in-texas-controls-accurate-raise-minimum-error-frames` 的原始 UTF-8 正文，未重新序列化。
SHA256 为 `84675bf563fbc35ecccd8b54c68fbc4d2d526688ae4d0e8165ee375fc9448a13`。
报告 artifact ID 为 `17473952143`，测试提交为 `0d8036ccc96f331688ecd6284834cafd05fb80fc`。
APK SHA256 为 `f2caec2c86d16a04506672382f8a1a2e66cc692cc022b16e36964c48a114f874`。

前六帧提示文字 y120、面板 y80，末帧退场时分别为 y74、y34。
最后一帧的真实 PNG 仍显示完整面板，原比较容差却允许面板遮罩变化，覆盖了已采集的稳定画面。
单元测试复用真实节点元数据及时间戳，使用合成像素验证位置变化时的稳定窗口，真实 PNG 仍保留于原 CI 报告。
