# NOTICE

本仓库基于 **magpie-community/plugins** 的 `packages/raccoon`（`@magpie-community/opencode-raccoon-auth` 0.1.34，提交 `7c9ef5cb`，MIT License）的本地副本，在其上做本地补丁与第三至六轮打磨：

- 2026-12-09 / 12-11 / 12-15 claim-page 本地补丁：127.0.0.1 领取页（验证码 SDK 由浏览器加载、`captcha_param` 提交给 `daily-claim/prepare` 与 `daily-claim`）、端口与 key 持久化到 `raccoon-claim-page.json`、5–23 点自动打开浏览器、补丁重切到上游 0.1.34。
- 2026-12-17 第三轮本地打磨：
  - `tests/`（6 文件 94 项离线测试）、`scripts/check.mjs`、`package.json` 的 `scripts.test` / `scripts.check` 与 `files` 清单
  - 响应 `model` 回显收窄（`servedEchoModelFor`）、SSE 逐行跨 chunk 与 `[DONE]` 规范（`transformSseStream` / `rewriteSseDataLine`）、`reasoning_content` ↔ `reasoning` 双写
  - 错误分类（401 `X-Magpie-Sign-In` expired/kept、403 风控/内容/权限、429 `Retry-After` 秒数与 HTTP 日期、5xx/超时/取消）、本地账号冷却、`200109` 保持 3 小时 `resets_at` 且不记本地短冷却
  - `src/redact.mjs` 脱敏模块及在错误响应、日志、领取页报错上的应用
  - 流式首包 / 首块 / 空闲超时（`RACCOON_STREAM_FIRST_MS` / `RACCOON_STREAM_IDLE_MS`）
  - 目录缓存 single-flight + last-good stale、`warmCatalog` 退避
  - `RACCOON_CLAIM_PAGE_AUTO_OPEN` 自动开浏览器开关；`captchaCheckIn` 如实回报 `captcha`，不代解验证码
  - 文档：`README.md`、`CHANGELOG.md`、`NOTICE.md`、`assets/icon.png`、`.github/workflows/test.yml`、`.gitattributes`、`.gitignore`
- 2026-12-17 第四轮（模型 id 对外 slug 对齐）：
  - 两个目录模型公开 id 改为 `deepseek-v4.1-flash-1214`、`kimi-k3.1-pro`（显示名 `DeepSeek V4.1 Flash 1214`、`Kimi K3.1 Pro`）；上游 `sn-` id 保留在 `apiId` / `api.id`，旧 `sn-` 别名仍作为请求别名兼容
  - `MODEL_PUBLIC_IDS` / `MODEL_PUBLIC_NAMES` 与 `publicModelId` / `upstreamModelId` / `requestModelRemap` / `publicModelInfo`；`parseCatalog`、`configModels`、`runtimeModel`、`provider.models`、loader 出站映射、`thinkingOf` 与回显规则同步对齐
  - 新增 `tests/model-ids.test.mjs`（13 项）
- 2026-12-17 第五轮（静默自动领取每日积分）：
  - 新增 `auto-claim.mjs`（零 npm 依赖）：在官方域名（`www.xiaohuanxiong.com`）用隐藏无窗口 Edge/Chrome 加载阿里云验证码 SDK，首次回调返回失败逼出滑块，用拟人轨迹拖动滑块取得滑块票据；Node 侧用本账号 token 调用 `daily-claim/prepare` 与 `daily-claim`，`1000201` 重试、`1000204` 视为今日已领取；结束清理自己的子进程与临时配置目录
  - `performCheckIn` 在 `claimable` 时先尝试 `autoClaimToday`，关闭或失败回落到可见领取页 `captchaCheckIn`（仍如实回报 `captcha`）；环境变量 `RACCOON_AUTO_CLAIM`、`RACCOON_CAPTCHA_BROWSER`、`RACCOON_AUTO_CLAIM_TIMEOUT_MS`
  - 新增 `tests/auto-claim.test.mjs`（6 项）；`package.json.files` 纳入 `auto-claim.mjs`
- 2026-12-17 第六轮（响应 model 回显归一为目录公开 id）：
  - 新增 `echoModelId`，`servedEchoModelFor` 与 loader 传给 `rewriteSseModel` 的目标统一为目录公开 id；即使宿主传入 `api.id`（上游 `sn-` id），响应 `model` 与 magpie `served` 也写公开 slug，不记录上游原始 id；真正不同的模型仍透传
  - 更新 `tests/model-ids.test.mjs`、`tests/echo-sse.test.mjs`，`node --test` 共 118 项

本仓库是给本机 magpie 使用的本地补丁集，不是上游官方发布版本；与 SenseTime / 小浣熊（`xiaohuanxiong.com`）没有隶属或合作关系，也未经其认可。私人仓库，请勿外传或公开分发。

领取页 HTML 与 `auto-claim.mjs` 只在用户浏览器或本机隐藏无窗口 Edge/Chrome 里引用阿里云验证码 SDK（`https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js`），SDK 不随本包分发。

包内与测试中不含真实凭据、JWT 或完整手机号；测试固定数据均为假 token 与占位号码。

主要文件：

```text
index.mjs              provider 钩子与主要逻辑
auto-claim.mjs         静默自动领取每日积分（隐藏浏览器滑块票据 + 官方 API）
opencode.mjs           OpenCode 旧入口
opencode2.mjs          OpenCode 2.x 入口
src/redact.mjs         凭据 / 手机号脱敏
scripts/check.mjs      静态检查与测试守卫
tests/*.test.mjs       8 个离线测试文件（118 项）
assets/icon.png        插件图标
.github/workflows/test.yml  CI 语法检查与测试
```
