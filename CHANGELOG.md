# CHANGELOG

## 0.1.34-local.20261217-r3 — 2026-12-17

基线：`@magpie-community/opencode-raccoon-auth` 0.1.34（上游 `magpie-community/plugins` 的 `packages/raccoon`，提交 `7c9ef5cb`），保留 2026-12-09 / 12-11 / 12-15 的 claim-page 本地补丁语义；不改 provider / 模型对外 id，不新增外部依赖。

- 测试与检查：新增 `tests/`（6 个测试文件，94 项离线用例）与 `scripts/check.mjs`；`package.json` 增加 `scripts.test`（`node --test`）与 `scripts.check`（静态检查 + 实跑测试，强制 0 失败、至少 40 项）。覆盖模型目录解析与能力字段、思考档位映射与请求改写、回显规则、SSE 逐行跨 chunk / 换行保留 / `[DONE]` 补齐与停读 / 首包与空闲超时、401/403/429/5xx/超时/取消错误分类、`Retry-After` 秒数与 HTTP 日期、账号冷却、脱敏、token refresh single-flight、claim/captcha 判定、目录 single-flight / last-good / stale、loader 端到端失败路径。
- 回显与 SSE：新增 `servedEchoModelFor`，只重写等价回声、已知槽位名（`raccoon` / `default` / `auto`）或同一目录模型 id↔显示名；未知上游值透传，不掩盖真实换模型。新增 `transformSseStream` / `rewriteSseDataLine`，逐行处理并跨 chunk 保留 LF/CRLF 与空行，缺少 `data: [DONE]` 时补齐，见到 `[DONE]` 立即停止并取消上游 reader。非流式 JSON 与流式 delta/message 双写 `reasoning_content` ↔ `reasoning`。
- 错误、冷却与脱敏：新增 `src/redact.mjs`（Bearer / Basic / JWT / key / `access_token`、`refresh_token`、`secret`、`password` 等字段 / 完整手机号 / headers），应用到 `maskSaid`、`replySaid`、`vendorSaid`、错误响应、错误日志与领取页报错。新增 `classifyUpstreamError` / `classifyThrownError` / `decorateUpstreamError` / `thrownErrorResponse`：401 `X-Magpie-Sign-In` 确属登录失效才 `expired`，续期短暂失败（5xx/网络）保持 `kept`；403 拆 `raccoon_risk_control`（10 分钟冷却）/ `raccoon_content_filtered` / `raccoon_permission_denied`；429 解析并回写 `Retry-After`（秒数 / `retry-after-ms` / HTTP 日期），记本地账号冷却（默认 60 秒、封顶 30 分钟），冷却期内直接回 429 `account_cooldown` 且不发上游；200109 保持 3 小时 `resets_at` + `Retry-After: 10800`，不记本地短冷却；5xx 中文提示，流式超时 504 `upstream_timeout`，取消 499 `request_aborted`，其它网络错误 502 中文提示。
- 流式韧性：聊天的流式请求增加首包（响应头）超时与流内首块/空闲超时（`fetchWithFirstByteTimeout` + `transformSseStream`），默认 120 秒 / 120 秒 / 300 秒，可用 `RACCOON_STREAM_FIRST_MS`、`RACCOON_STREAM_IDLE_MS` 覆盖；没有总时长上限，不砍长回答。
- 目录缓存：`fetchLiveModels` 增加 per-origin single-flight 与 last-good，TTL 过期上游失败先回旧目录并标记 stale，失败不写缓存；`warmCatalog` 共用 single-flight 并在失败/stale 后 60 秒内不再重试；`provider.models` 对 stale 目录的 runtime model 标 `stale: true`。
- 领取页与安全默认：新增 `RACCOON_CLAIM_PAGE_AUTO_OPEN` 开关（默认开启；设 `0`/`false`/`off`/`no` 关闭自动打开浏览器，领取页与签到消息里的本机地址仍可用）；`captchaCheckIn` 保持如实回报 `captcha` 结局、不代解验证码；领取页错误输出经脱敏；保存的 `raccoon-claim-page.json` 只含 port 与 18 位 hex 本地 key。
- 文档与补丁集：README 按 bohr 风格重写；新增 `CHANGELOG.md`、`NOTICE.md`、`assets/icon.png`、`.github/workflows/test.yml`、`.gitattributes`、`.gitignore`；`package.json.files` 纳入 `src/`、`scripts/`、`tests/`、`assets/` 与两份新文档；补丁集更新为 `raccoon-0.1.34-to-local.patch`（旧 `claim-page.patch` 保留存档）。
- 验收：`node --test` 94 项通过；`node scripts/check.mjs` 输出 `CHECK_OK`（tests=94 pass=94 fail=0）；全部 `.mjs` `node --check` 通过。未验证：未重载运行中的 magpie、未向真实上游发请求，真实 429/403/风控、HTTP 日期 `Retry-After`、SSE 超时与浏览器自动打开只由离线 mock 覆盖。

## 2026-12-09 至 2026-12-15 — claim-page 本地补丁（保留语义）

- 2026-12-09：每日积分改为人工滑块验证后，插件在进程内起 127.0.0.1 领取页，加载上游验证码 SDK，把 `captcha_param` 提交给 `/api/web/points/v2/daily-claim/prepare` 与 `/api/web/points/v2/daily-claim`；签到发现可领时自动开浏览器（北京时间 05:00–23:00，6 小时内未看未开才开）。
- 2026-12-11：领取页端口与 key 持久化到 `raccoon-claim-page.json`，magpie 重启后旧链接仍可打开。
- 2026-12-15：补丁重切到上游 0.1.34（保留 `spawn` 与 `createCipheriv` 两边 import）。
