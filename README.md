# clrn-az

来玩 Android Staging 原生回归测试，主分支为 `master`。应用由 `laiwan_react_native` 的 GitHub Actions 构建，新 APK 发布到 [CLRN-AZ Releases](https://github.com/albitsj/clrn-az/releases)。旧部署记录继续读取原 CLRN Release。

- `android/`：全部原生用例、下载与校验工具、766 张正式截图基准。
- `visual/`、`e2e/`：从 CLRN 同步的场景定义、业务夹具及代理依赖；保留路径以减少迁移变化，不包含 H5 测试入口或网页截图基准。来源提交：`kevinanew/clrn@2777b8b`，后续变更在本仓库维护。
- `scripts/`：检查工具、账号分区、staging 部署记录解析。
- `deployments/staging.json`：发布后提交的部署身份，触发 master 上的安卓工作流。

安装与静态验证（固定工具版本与首次克隆的 hook 安装见 [提交前检查](docs/pre-commit.md)）：

```sh
npm ci
uv venv --python 3.12.12 .venv
uv pip install --python .venv/bin/python -r requirements-dev.txt
source .venv/bin/activate
pre-commit install
pre-commit run --all-files
npm run check
python3 -m unittest discover -s android -p 'test_*.py'
npx playwright test --config android/playwright.config.ts --list
```

`npm run check` 同时执行复杂度、架构与新增重复门禁；工具版本、实测结果、历史迁移清单和负例验证见
[静态质量门禁](quality/README.md)。本地检查只读，不启动设备或访问业务接口；原生用例收集不代表设备运行通过。
提交前 hook 复用 `npm run lint` 和 `npm run typecheck`；CI 使用同一份配置，并继续运行用例收集与完整单元测试。

运行真实 APK、更新截图与 CI 配置见 [Android 测试说明](android/README.md)。本地执行需独立测试账号；已有本机池可通过 `CLRN_TEST_ACCOUNT_POOL` 指向同一文件并用 `node scripts/with-test-account.mjs -- node android/run-visual.mjs` 获取本机锁。禁止借用 CI 账号。

Actions 使用 `CLRN_CI_TEST_ACCOUNTS_V2`（安卓新 70 个账号）和 `TESTING_API_TOKEN`。应用仓库通过更新本仓库的 `deployments/staging.json` 触发 Android 回归。

账号分配器在独占锁内、启动模拟器测试前，将当前任务账号设置为 10000 金币，并通过真实钱包接口回读核对。
持续集成和本机共用同一准备逻辑；失败时停止测试，本机释放账号锁。详见 [余额准备](android/README.md#测试开始前的金币准备)。

`staging-android-*` 分支会发布独立测试 Release。CI、本机下载、定时和手动任务都使用当前检出提交的 `deployments/staging.json`。测试应用 PR 时，应在测试 PR 的部署记录中固定 `release_repository`、`release_tag` 和完整应用提交。

测试侧真实业务 API 的选线、重发策略与定向验证见 [网络模块说明](docs/business-network.md)。
