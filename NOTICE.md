# NOTICE

本仓库基于 **magpie-community/plugins** 的 `packages/raccoon`（`@magpie-community/opencode-raccoon-auth` 0.1.34，提交 `7c9ef5cb`，MIT License）的本地副本，在其上做本地补丁与第三轮打磨：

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

本仓库是给本机 magpie 使用的本地补丁集，不是上游官方发布版本；与 SenseTime / 小浣熊（`xiaohuanxiong.com`）没有隶属或合作关系，也未经其认可。私人仓库，请勿外传或公开分发。

领取页 HTML 只在用户浏览器里引用阿里云验证码 SDK（`https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js`），SDK 不随本包分发；本包不代解验证码、不代领每日积分。

包内与测试中不含真实凭据、JWT 或完整手机号；测试固定数据均为假 token 与占位号码。

主要文件：

```text
index.mjs              provider 钩子与主要逻辑
opencode.mjs           OpenCode 旧入口
opencode2.mjs          OpenCode 2.x 入口
src/redact.mjs         凭据 / 手机号脱敏
scripts/check.mjs      静态检查与测试守卫
tests/*.test.mjs       6 个离线测试文件（94 项）
assets/icon.png        插件图标
.github/workflows/test.yml  CI 语法检查与测试
```
