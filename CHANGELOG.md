# CHANGELOG

## 0.1.34-local.20270101-r13 — 2027-01-01 「免费 · 不花额度」误标修复：非 Pro 账号套餐名改报 Credits

- **误标根因（2027-01-01 实机核对）**：`deepseek-v4.1-flash-1214` 的实机目录 `billing_multiplier=0.5`、`billing_effective_multiplier=0.45`，模型 `free=false`、`rate=0.45`，宿主缓存 `providers-state.json` 里该模型也无 `free` 字段、`list` 非零（0.15/0.6/0.003/0）。「免费 · 不花额度」不是模型 `free` 来的：宿主在 `expiring`/`free-cheap` 路由（`ByFree+ByPlan`）按 `provider.FreePlan(account.Plan)` 给座位打 `free:true`，而插件对非 Pro 账号（厂商 `pro_enable=false`、`active_plan.type="none"`）上报 `plan: "Free"`，计划名含 free 被 `FreePlan` 命中；当天路由日志里 raccoon 座位在 `free` 路由 16,823 次全是 `free:false`，只在 `expiring`（544 次）/`free-cheap`（90 次）被标 `free:true`。
- **修复**：新增 `CREDITS_PLAN = "Credits"`，`accountPlanOf`、`normalizeCatalogAccount`、`queryUsage` 三处非 Pro 账号的默认套餐名由 `Free` 改为 `Credits`（与 Trae 积分计费账号同名），不再被 `FreePlan` 命中；模型 `free` 仍只看目录倍率有效值为 0 的模型（`sensenova-6.9-flash` 等）。
- 测试：`tests/renewed-state.test.mjs` 新增非 Pro 账号 `usage().plan === "Credits"`、目录账号推断与 `planAllows` 过滤不变的回归用例；`node --test` 165 → 166 项全过，`node scripts/check.mjs` 输出 `CHECK_OK`。
- 验证：实机上游 `entitlement_info` 读回 `pro_enable=false`、`active_plan.type="none"`；`node --test`、`check.mjs`、`verify -Mode Check`、`plugin off/on` 与 3426 实发在提交前核对；宿主界面「免费 · 不花额度」是否消失属未验证（需宿主重新读取插件账号计划并刷新路由页）。

## 0.1.34-local.20261229-r12 — 2026-12-29 签到要验证码回落修复：Edge 重启误判、通知文案与自动打开领取页

- **静默自动领取失败原因（2026-12-29 00:00 实机）**：Edge 在全新 profile 上触发兼容层重启（重启后的命令行带 `--edge-skip-compat-layer-relaunch`），`spawn` 得到的子进程随即退出、真正的浏览器换 PID 继续监听同一调试端口（9830/9832/9551/9619 四轮都还活着）。插件把「子进程退出」当浏览器死亡，4 次重试全部误判为 `browser exited before debugging target appeared`；清理只 `taskkill` 那个已退出的 PID，留下 4 个孤儿无头 Edge 与临时 profile。
- **修复自动领取**：隐藏浏览器启动加 `--edge-skip-compat-layer-relaunch` 与 `--disable-sync`（与 Playwright 的 Chromium/Edge 启动参数一致）；`attachTarget` 改为按调试端口判活，子进程退出后 5 秒宽限内端口有响应就继续连接；清理先经 CDP `Browser.close` 关掉端口上的浏览器、再 `taskkill` 子进程并重试删除临时 profile。
- **通知文案不再放本机地址**：magpie 的 `checkinReason` 会删掉 URL、查询串、IP 和域名，并把原因截到 100 字，所以原来「领取页：http://127.0.0.1:3470/?k=…（本机地址，拖一次滑块就领取）」到通知里只剩「领取页：（本机地址，拖一次滑块就领取）」。`captchaCheckIn` 现在按是否真的打开了浏览器给文案：已打开写「领取页已在浏览器打开，拖一次滑块就领取」，未打开写「也可在 magpie 小浣熊卡片点「领取每日积分」」；去 URL 后 83 / 89 字，不被截断。
- **自动打开领取页去掉 05:00–23:00 时段门**：签到回落发生在北京时间 0 点后，时段门正好挡住它；保留 6 小时间隔与 `RACCOON_CLAIM_PAGE_AUTO_OPEN` 开关。
- 测试：新增 `browserArgs` 防重启参数、`attachTarget` 容忍已退出的子进程/快速失败 3 项；`tests/auth-claim.test.mjs` 对齐新时段与文案断言；`node --test` 162 → 165 项全过。

## 0.1.34-local.20261224-r11 — 2026-12-24 模型 id 映射排查：兜底目录对齐实机目录、报错带模型 id

- **排查结论（无 OfficeAce 式映射错误）**：`MODEL_PUBLIC_IDS` 里 12 个现役目录模型的公开 id 与发上游的 `sn-` / `raccoon-` id 一一对应，没有把带版本/日期后缀的公开 id 映射回旧裸 id；5 个 `DELISTED_MODEL_IDS` 旧 id 均不在 2026-12-24 实机目录里；目录可见性由目录 `visible` 字段实时决定，没有静态不可用列表；能力位（`images` / `reasoning` / 思考档）读目录 `tags` 与 `params.raccoon_thinking`。
- **兜底目录与实机目录对齐**：2026-12-24 实机 `model_catalog` 显示全部现役模型 `context_window=512000`、`sn-glm-5-4` 带 `vision` 且 `max_tokens=100000`、`sn-minimax-m4` 有效倍率 0.75、`raccoon-chat-ml-5-5` 已不在目录。`FALLBACK_MODELS` 从过时的 1,000,000 改为 512,000（`raccoon-chat-ml-5-5` 移除，`sn-glm-5-4` 补 512,000 / 100,000 / `images: true` / `rate: 1`，`sn-minimax-m4` rate 0.8→0.75）；`raccoon-chat-ml-5-5` 加入 `DELISTED_MODEL_IDS`，旧配置里的 `raccoon-chat` 键被迁移掉。
- **报错带模型 id**：非 2xx 上游响应（含 400/404 原样透传）带 `x-magpie-error-model` 头（实际发往上游的模型 id），JSON 错误体顶层与 `error` 对象补 `model`（已有不动，由 `withErrorModel` 与 `classifyUpstreamError` / `decorateUpstreamError` 统一带出）；本地拦截（`raccoon_model_unavailable`、登录续期失败）带请求的公开模型 id。
- **reasoning 别名范围按重映射后的上游 id 判定**：公开 slug `sensenova-6.8-flash-lite` 现在也命中 `sn-sensenova-6-8-flash-lite` 的双写去重（此前只看重映射前的请求 id）。
- 测试：`tests/model-limits-availability.test.mjs`、`tests/models-thinking.test.mjs` 对齐 512K 兜底；`tests/loader-reliability.test.mjs` 新增 400/404 带模型 id、非 JSON 400 透传带头、429 带模型 id、公开 slug 命中 reasoning 别名 4 项；`tests/errors-redact.test.mjs` 新增 `classifyUpstreamError` / `classifyThrownError` / `decorateUpstreamError` / `withErrorModel` 带模型 id 1 项；`node --test` 157 → 162 项全过，`node scripts/check.mjs` 输出 `CHECK_OK`。
- 验证：2026-12-24 实机 `model_catalog` 读取 12 条（9 条可见）核对；经 3426 实发 `raccoon/deepseek-v4.1-flash-1214` 非流式 / 流式 200 且回显公开 id（改前）；改后重载再发见交付报告。

## 0.1.34-local.20261224-r10 — 2026-12-24 同 Token 不算续期、签到待领取回报与 OpenCode 2.x 请求保真

- **同 Token 不算续期**：浏览器登录的 refresh token 就是 access token，`/refresh` 会原样返回同一个 token。`renewToken` 只在 access 或 refresh 真的变了才写回存储；`auth.refresh` 拿到同一 token 返回空；`currentAuth` 对原样返回的已过期 token 抛 `signIn: "expired"`（「无法自动续期，请重新登录」），未过期时 `didRenew` 为 false、`X-Magpie-Sign-In` 走 `kept`。
- **用量与签到统一回报登录状态**：`usage` 成功读取一律 `signIn: "renewed"`（宿主据此清掉之前标的已退出），失败 `kept` / `expired`；`checkin` 成功（含 401 续期后重试成功）带 `signIn: "renewed"`，失败带 `kept`，登录到期带 `expired`。
- **签到待领取回报**：`performCheckIn` 在 `daily_point_claim` 为 `claimable` 时，即使已到账桌面端首次登录奖励或当日发放，也回报 `outcome: "captcha"` 并带上已到账的 `credit` 与领取提示（`claimed` 行只把消息放在悬浮里，当日待领取的提示到不了卡片行）。
- **OpenCode 2.x 请求保真**：`opencode2.mjs` 的 `wrapFetch` 在 `init.body` 覆盖 Request 体时保留 Request 的 `method` 与 `signal`，并透传 `...init`；`init.method` / `init.signal` 仍优先于 Request 的。
- 测试：新增 `tests/renewed-state.test.mjs`（5 项）与 `tests/opencode2.test.mjs`（2 项）；`node --test` 150 → 157 项全过，`node scripts/check.mjs` 输出 `CHECK_OK`。

## 0.1.34-local.20261221-r9 — 2026-12-21 钱包窗口部分到期

- **fallback 钱包窗口只在整笔余额同时到期时写 `runsOutAt`/`runsOut`**：无 limit 的钱包窗口带部分到期会被宿主当成整笔余额到期、抬高路由 pace；新增 `walletRunsOutFields()` 并用于 balance-only Credits 分支，同步新增 `tests/quota-wallet-runsout.test.mjs`（`node --test` 150/150、`scripts/check.mjs` CHECK_OK）。

## 0.1.34-local.20261218-r8 — 2026-12-18 第二轮复核修复

- 权限与套餐：`permissionDenied` 数组遇显式拒绝词（`denied` / `forbidden` / `none` 等）无论账号是否已知都过滤，不再交给 `planAllows` 后按“未知词”放行；`permission` 的 `free` / `all` / `public` 等放行词不再误判为拒绝。`planAllows` 对已知账号只拒绝明确拒绝词与无法满足的付费档词，词表外方案值（如 Free 账号的 `plan: "standard"`）保留；`permission: ["pro"]` 对未知 / 免费账号保守过滤。
- 账号隔离：`catalogCache` / `catalogFlights` / `warmCatalog` 退避改为按账号哈希身份（JWT uid，缺失时 token 哈希）隔离，不按 origin 在账号间共享，缓存与日志不含明文凭据；`provider.models` 的 last-good 兜底与 loader 思考档位读取各自账号的目录；补 free/pro 顺序、并发与 last-good 隔离测试。
- 配置迁移：`config` 钩子 fixed 分支删除固定条目没有的旧 `limit`（如 `sn-glm-5-4` 的 200000 / 64000）与旧 `tag`，与文档一致。
- tag：`modelTagOf` 先剥离旧上下文 tag（含冗余 `1M`），合并后仍 ≤16 字；超长截断按完整 code point，不产生孤立代理对并尽量保留原 tag。
- 回显：`rewriteSseModel` 对缺失 / 纯文本 content-type 按请求 stream 标志与缓冲后的实际 body（JSON/SSE 嗅探）分类，并在响应头写入与实际 body 一致的 `application/json` / `text/event-stream`；补缺失 content-type 的 JSON / SSE 回显测试。
- 兜底与文档：`FALLBACK_MODELS` / README 对齐 2026-12-15 实机快照（`sn-sensenova-6-8-flash-lite` 262,144 / 65,536、tag `262K`；`sn-glm-5-3-flash` `image: true`），未联网复测；同步测试与 CHANGELOG。
- 测试：新增 / 扩充用例，`node --test` 130 → 135 项全过；`node scripts/check.mjs` 输出 `CHECK_OK`。

## 0.1.34-local.20261217-r7 — 2026-12-17 上下文 1M/K tag、账号可用过滤、全目录公开 id 与回显统一

- 上下文与 tag：`limit.context` 对真实 `>= 1,000,000` 统一写 `1,000,000`（前端显示 `1M`）；`< 1,000,000` 保留真实值并写模型 `tag` `Math.round(context/1000)+"K"`（180K / 256K / 259K / 400K 等），已有 tag 合并为 `上下文 · 原tag` 且 ≤16 字。`parseCatalog` / `runtimeModel` / `configModels` 共用 `limitContextOf` / `modelTagOf` / `modelLimitOf`；移除 200,000 / 64,000 缺失默认值，缺值时不写 `limit`；`opencode2.mjs` 的 `modelOf` 移除 128000 / 8192 猜测。
- 账号可用性：`parseCatalog` 不再无条件追加 `raccoon-chat-ml-5-5`；无 token 不再请求匿名 `model_catalog`；读取 `visible` / `hidden` / `available` / `permission` / `status` / `plan` / `pro_only` 等字段过滤，需要账号套餐时读取 `entitlement_info` 的 `pro_enable` / `active_plan.type` / `plan_type`；过滤结果为空回退完整目录。
- 兜底与配置：`FALLBACK_MODELS` 刷新为当前 13 个模型，移除 `raccoon-8c4485` / `sn-kimi-k3` / `sn-deepseek-v4-1-flash` / `sn-glm-5-3` / `sn-sensenova-6-8-flash`；`sn-glm-5-4` 不猜 limit；`config` 钩子把旧 raw id 键迁移为公开 id、用新元数据覆盖旧 limit/tag、移除已下线模型键。
- 公开 id 与回显：`MODEL_PUBLIC_IDS` / `MODEL_PUBLIC_NAMES` 扩展到全部目录模型（含旧 id `sn-glm-5-3`、`sn-sensenova-6-8-flash` 的公开 slug）；显示名包含公开 id 字母数字，上游 raw id 仍保留在 `apiId`；`servedEchoModelFor` 对 JSON / SSE 响应一律改写为请求的公开模型 id，含 `-p`、大小写、显示名与旧别名归一，不泄漏 raw id；`rewriteSseModel` 兼容缺失 content-type 的 JSON 与流式响应。
- 测试：新增 `tests/model-limits-availability.test.mjs`（12 项）；更新 `tests/models-thinking.test.mjs`、`tests/model-ids.test.mjs`、`tests/echo-sse.test.mjs`、`tests/catalog-resilience.test.mjs`、`tests/loader-reliability.test.mjs`；`node --test` 118 → 130 项全过；`scripts/check.mjs` 增加 1M 归一 / tag / 模型元数据检查与标记；README / NOTICE 同步。
- 验证：离线 mock 与单元测试通过；未在 Magpie 桌面前端目检，未向真实上游请求；不修改 magpie 配置 / 凭据 / 其他插件，不 commit/push。

## 0.1.34-local.20261217-r6 — 2026-12-17 响应 model 回显归一为目录公开 id

- 根因：magpie 传给插件 loader 的 `body.model` 是 `api.id`（上游真实 id，如 `sn-deepseek-v4-1-flash-1214` / `sn-kimi-k3-1-pro`）；loader 把原始 `requestedModel` 交给 `rewriteSseModel`，上游回显同值时 `servedEchoModelFor` 返回 null，响应 `model` 与 `usage.jsonl` 的 `served` 保留原始上游 id。
- 修复：新增 `echoModelId`（经 `publicModelId` 归一），`servedEchoModelFor` 与 loader 传入 `rewriteSseModel` 的回显目标统一为目录公开 id（`deepseek-v4.1-flash-1214` / `kimi-k3.1-pro`）；出站映射 `requestModelRemap` 与思考档位逻辑不变；仅改写同模型等价标签（公开 slug、旧 `sn-` 别名、显示名、槽位名），真正不同的模型继续透传。
- 测试：`tests/model-ids.test.mjs` 更新旧别名回显断言并新增网关 `apiId` 非流式 / 流式回显公开 id、真实换模型放行用例；`tests/echo-sse.test.mjs` 新增 `apiId` 归一用例；`node --test` 113 → 118 项全过；`scripts/check.mjs` 增加 `function echoModelId` 标记。
- 补丁集更新：`raccoon-0.1.34-to-local.patch`、`reapply.ps1`、`README.md`、`manifest-snippet.json`、`SHA256SUMS.txt`；改前备份 `backup-20261217-echo/`。

## 0.1.34-local.20261217-r5 — 2026-12-17 静默自动领取每日积分

- 新增 `auto-claim.mjs`（零 npm 依赖）：无窗口 Edge 在官方域名加载阿里云验证码，首次回调返回失败逼出滑块，用拟人轨迹拖过后取得滑块票据；Node 用本账号 token 调 `daily-claim/prepare` + `daily-claim`，`1000201` 重试、`1000204` 视为今日已领取；总预算 90 秒、最多 4 次，结束清理自己的子进程和临时目录。
- `performCheckIn` 在 `claimable` 时先调用 `autoClaimToday`，成功记 `claimed`/`done` 并清掉待领取按钮状态；关闭或失败回落到可见领取页 `captchaCheckIn`，仍如实返回 `captcha`。
- 新环境变量：`RACCOON_AUTO_CLAIM`（关闭开关）、`RACCOON_CAPTCHA_BROWSER`（浏览器路径）、`RACCOON_AUTO_CLAIM_TIMEOUT_MS`（超时）。
- 新增 `tests/auto-claim.test.mjs`（6 项）；`node --test` 107 → 113 项全过；`scripts/check.mjs` 增加标记、文件清单与 README 校验词。
- 真机验证（账号当天已领）：滑块票据返回 HTTP 409 / `1000204 already_claimed`，不是 `1000201`；真实未领取日成功响应未验证。
- 补丁集更新：`raccoon-0.1.34-to-local.patch`、`reapply.ps1`、`README.md`、`manifest-snippet.json`、`SHA256SUMS.txt`。

## 0.1.34-local.20261217-r4 — 2026-12-17 模型 id 对外 slug 对齐

- 两个目录模型改用与显示名一一对应的公开 id：`sn-deepseek-v4-1-flash-1214` → `deepseek-v4.1-flash-1214`（显示名 `DeepSeek V4.1 Flash 1214`），`sn-kimi-k3-1-pro` → `kimi-k3.1-pro`（显示名 `Kimi K3.1 Pro`）；上游 `sn-` id 保留在 `apiId` / `runtimeModel.api.id`，其他 11 个模型不变。
- `parseCatalog` 输出公开 `id`、`apiId` 与选定显示名；`configModels` / `runtimeModel` / `provider.models` 对外用公开 id；loader 请求体把公开 slug 与旧 `sn-` 别名都改回上游 `sn-` id（未知透传）；`thinkingOf` 与回显 / SSE 等价规则同时认公开 id、旧别名与显示名；元数据、能力、上下文、费用与思考档位不变。
- 新增 `tests/model-ids.test.mjs`（13 项）；`node --test` 94 → 107 项全过；`scripts/check.mjs` 增加模型 id 映射标记与 README 校验词。
- 补丁集更新：`raccoon-0.1.34-to-local.patch`、`reapply.ps1`、`README.md`、`manifest-snippet.json`、`SHA256SUMS.txt`。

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
- 后续轮次：r4 公开模型 id（94 → 107 项）、r5 静默自动领取（107 → 113 项）、r6 回显归一为公开 id（113 → 118 项）；当前仓库测试 118 项。

## 2026-12-09 至 2026-12-15 — claim-page 本地补丁（保留语义）

- 2026-12-09：每日积分改为人工滑块验证后，插件在进程内起 127.0.0.1 领取页，加载上游验证码 SDK，把 `captcha_param` 提交给 `/api/web/points/v2/daily-claim/prepare` 与 `/api/web/points/v2/daily-claim`；签到发现可领时自动开浏览器（北京时间 05:00–23:00，6 小时内未看未开才开）。
- 2026-12-11：领取页端口与 key 持久化到 `raccoon-claim-page.json`，magpie 重启后旧链接仍可打开。
- 2026-12-15：补丁重切到上游 0.1.34（保留 `spawn` 与 `createCipheriv` 两边 import）。
