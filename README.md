<div align="center">

<img src="assets/icon.png" width="112" alt="商汤小浣熊">

# 商汤小浣熊 for magpie

### 每日积分静默自动领取：四种登录方式、模型按账号目录同步，失败回落到领取页。

[![version](https://img.shields.io/badge/version-0.1.34-111111)](CHANGELOG.md)
[![channel](https://img.shields.io/badge/channel-Raccoon%20web-2f81f7)](#通道)
[![models](https://img.shields.io/badge/models-account%20catalog-6ea8fe)](#模型目录)
[![license](https://img.shields.io/badge/license-MIT-111111)](NOTICE.md)

<sub>非官方 · 独立分支 · 基于 magpie-community/plugins packages/raccoon 0.1.34 · 维护 <a href="https://github.com/Zey0829">Zey0829</a></sub>

</div>

---

> 非官方插件，与商汤科技 / 小浣熊（`xiaohuanxiong.com`）没有隶属或合作关系。
> 私人仓库，请勿外传或公开分发。

把 [magpie](https://usemagpie.ai)（同时兼容 OpenCode）接到商汤小浣熊（SenseTime Raccoon）。provider id 为 `raccoon`，包名 `@magpie-community/opencode-raccoon-auth`：聊天走小浣熊网页端同一套 OpenAI 兼容接口，模型目录按账号同步，积分、签到与每日领取都按网页端行为对齐。

## 通道

- 入口基址：`https://xiaohuanxiong.com/api/web/llm/v2`，聊天走 `chat/completions`，模型目录走 `model_catalog`。可用 `RACCOON_MAIN_SITE_URL`、`RACCOON_LLM_BASE_URL`、`RACCOON_AUTH_API_BASE` 覆盖主站与接口地址。
- 桌面客户端伪装：聊天请求带小浣熊桌面客户端 1.3.0 的请求头（客户端内置 openai-python 2.8.0 的 `User-Agent: AsyncOpenAI/Python 2.8.0` 与 `X-Stainless-*`，以及 `x-client-name`、`x-client-platform`、`x-client-version`、`x-client-os-version`、`x-client-channel: official`），不带宿主或 agent 自己的请求头。
- 会话与轮次：每个聊天请求带 `X-RACCOON-Call-Kind: session_turn`、`X-RACCOON-Session-ID` 与 `X-RACCOON-Turn-ID`。宿主给了会话 id 时直接使用（`x-magpie-raccoon-session` 或宿主会话）；没有时由账号和首条用户消息派生，同一会话的每一轮使用同一个 id，轮次 id 每轮更新。
- 响应回显：JSON 与 SSE 响应里的 `model` 统一改写为请求的公开模型 id（例如请求 `sn-deepseek-v4-1-flash-1214` 或 `deepseek-v4.1-flash-1214` 都回显 `deepseek-v4.1-flash-1214`；请求 `sn-qwen4-max` 或 `qwen4-max` 都回显 `qwen4-max`）。上游返回的 raw id、旧别名、显示名或槽位名（`raccoon` / `default` / `auto`）都不会出现在响应里，magpie `usage.jsonl` 的 `served` 与响应一致；只有空值或请求没有 model 时保持原样。非流式 JSON、流式 SSE 以及缺少 content-type 的 JSON/流式响应都走同一改写。
- SSE 与思考文本：非流式 JSON 与流式 delta/message 都做 `reasoning_content` ↔ `reasoning` 双写；SSE 逐行跨 chunk 保留 LF/CRLF 与空行，缺少 `data: [DONE]` 时在结尾补齐，见到 `[DONE]` 立即停止读取并取消上游 reader。
- 流式超时：

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_STREAM_FIRST_MS` | `120000` | 响应头（首包）等待，以及流内首块等待 |
| `RACCOON_STREAM_IDLE_MS` | `300000` | 流内块间空闲超时 |

  没有整轮总时长上限，不会砍长回答；首包超时映射 504 `upstream_timeout`，流内超时补一条 `stream_first_chunk_timeout` / `stream_idle_timeout` 错误帧后以 `[DONE]` 结束。非流式请求不加这些超时。

- 错误分类与冷却：

| 上游结果 | 处理 |
|---|---|
| 401 登录失效 | 仅当确实无法续期（无 refresh、refresh 端点返回 4xx/expired、续期后的 token 仍被拒）才回 `X-Magpie-Sign-In: expired`；续期因 5xx/网络短暂失败保持 `kept`，不误删账号 |
| 403 | 拆成 `raccoon_risk_control`（风控提示，记 10 分钟冷却）、`raccoon_content_filtered`（内容审核提示，不冷却）、`raccoon_permission_denied`（权限提示） |
| 429 `200109` | 保留原 3 小时 `resets_at` 与 `Retry-After: 10800`，让 magpie 让账号休息 3 小时；不记本地短冷却 |
| 其它 429 | 解析 `Retry-After`（秒数、`retry-after-ms` 或 HTTP 日期）并回写数字秒数；记本地账号冷却（默认 60 秒、封顶 30 分钟），冷却期内直接回 429 `account_cooldown`，不向上游发请求 |
| 5xx / 超时 / 取消 / 网络 | 5xx 保留状态并附中文提示；流式超时 504 `upstream_timeout`；调用方取消 499 `request_aborted`；其它网络错误 502 并附中文提示 |

- 报错带模型 id：所有非 2xx 响应都带 `x-magpie-error-model` 头（实际发往上游的模型 id），JSON 错误体顶层与 `error` 对象补 `model`（已有不动），400/404 原样透传时也带上，一眼看出是哪个 id 出错；本地拦截（`raccoon_model_unavailable`、登录续期失败）带请求的公开模型 id。

- 脱敏：`src/redact.mjs` 会掩盖 Bearer / Basic / JWT / `sk-*` 等 key、`access_token`、`refresh_token`、`id_token`、`secret`、`password`、`authorization`、`cookie` 字段、URL 编码字段与完整手机号；错误响应、错误日志、`maskSaid` / `replySaid` / `vendorSaid` 与领取页报错都经过脱敏。

## 模型目录

- 目录接口 `GET /api/web/llm/v2/model_catalog` 按账号同步（全部以公开 slug 对外），展示上下文、最大输出、视觉/思考能力、积分倍率与限免（`Free`）标识。
- 只列账号有权限且可用的模型：未登录/非 oauth 时不请求匿名目录；目录条目带 `visible` / `hidden` / `available` / `permission` / `status` / `plan` / `pro_only` 等权限、可见性或套餐字段时按字段过滤（需要账号套餐时读取 `entitlement_info` 的 `pro_enable` / `active_plan.type` / `plan_type`），拿不到套餐的账号保守隐藏套餐受限条目；过滤结果为空时回退完整目录，不会返回空模型表。目录里没有的模型不追加默认模型。
- 上下文与 tag：真实上下文 `>= 1,000,000` 的模型把 `limit.context` 统一写成 `1,000,000`（前端显示 `1M`，不会出现 `1.0M`）；`< 1,000,000` 保留真实 `limit.context` 并写入模型 tag `Math.round(context/1000)+"K"`（如 `180K`、`262K`）；带有其它 tag 时先剥离旧上下文 tag 再合并为 `上下文 · 原tag`，总长不超过 16 字，截断按完整 code point，不产生孤立代理对。上游缺 `context_window` / `max_tokens` 时不写 `limit`，不猜默认值。
- 缓存 10 分钟，按账号哈希身份（JWT uid，无 uid 时哈希 token；缓存与日志不存明文凭据）隔离缓存与并发 single-flight，不按 origin 在账号间共享；TTL 过期且上游失败时返回该账号最后成功获取的目录并标记 `stale`（失败不写缓存，后续请求重试上游）；没有 last-good 时回退到内置静态兜底目录（实际以账号目录为准），旧 id（`raccoon-8c4485` / `raccoon-chat-ml-5-5` / `sn-kimi-k3` / `sn-deepseek-v4-1-flash` / `sn-glm-5-3` / `sn-sensenova-6-8-flash`）不在兜底目录中。
- 暴露示例（magpie 路由里的全名）：`raccoon/raccoon-work`、`raccoon/qwen4-max`、`raccoon/kimi-k3.1-pro`、`raccoon/deepseek-v4.1-flash-1214`。所有目录模型对外用与显示名一一对应的公开 id，上游真实 `sn-` / `raccoon-` id 保留在 `apiId` / `runtimeModel.api.id`；旧 id（如 `sn-kimi-k3-1-pro`、`sn-deepseek-v4-1-flash-1214`、`raccoon-chat-ml-5-5`）仍作为请求与回显别名兼容，不出现在模型表里，也不在响应里泄漏。

常见模型（以账号目录为准）：

| 公开 id | 上游目录 id（仍发给厂商） | 显示名 | 上下文 / tag | 思考档位 |
|---|---|---|---|---|
| `raccoon-work` | `raccoon-090dd3` | Raccoon-Work | 512,000，tag `512K` | minimal–max |
| `raccoon-work-260817-a` | `raccoon-19b265` | Raccoon-Work-260817-A | 512,000，tag `512K` | minimal–max |
| `raccoon-work-260817-b` | `raccoon-405a1c` | Raccoon-Work-260817-B | 512,000，tag `512K` | minimal–max |
| `sensenova-6.8-flash-lite` | `sn-sensenova-6-8-flash-lite` | SenseNova-6.8-Flash-Lite | 262,144 / 65,536，tag `262K` | off + minimal–max |
| `sensenova-6.9-flash` | `sn-sensenova-6-9-flash` | SenseNova-6.9-Flash | 512,000，tag `512K` | 按目录 |
| `qwen4-max` | `sn-qwen4-max` | Qwen4-Max | 512,000，tag `512K` | off + minimal–max |
| `minimax-m4` | `sn-minimax-m4` | MiniMax-M4 | 512,000，tag `512K` | 按目录 |
| `glm-5.4` | `sn-glm-5-4` | GLM-5.4 | 512,000 / 100,000，tag `512K` | 按目录 |
| `glm-5.3-flash` | `sn-glm-5-3-flash` | GLM-5.3-Flash | 512,000，tag `512K` | minimal–max |
| `deepseek-v4.1-flash-1017` | `sn-deepseek-v4-1-flash-1017` | DeepSeek-V4.1-Flash-1017 | 512,000，tag `512K` | off + minimal–max |
| `kimi-k3.1-pro` | `sn-kimi-k3-1-pro` | Kimi K3.1 Pro | 512,000，tag `512K` | minimal–max |
| `deepseek-v4.1-flash-1214` | `sn-deepseek-v4-1-flash-1214` | DeepSeek V4.1 Flash 1214 | 512,000，tag `512K` | 按目录 |

> 完整模型列表以账号目录为准；`sn-glm-5-3`（旧 id 仍映射到公开 `glm-5.3`）与 `sn-sensenova-6-8-flash`（公开 `sensenova-6.8-flash`）若目录返回也按同样规则显示上下文与 tag。`raccoon-chat-ml-5-5` 已不在目录，列在已下线列表里，旧配置会被迁移掉。`glm-5.4` 兜底为 512,000 / 100,000、带视觉（`image: true`）；`glm-5.3-flash` 带视觉；`sensenova-6.8-flash-lite` 兜底为 262,144 / 65,536、tag `262K`。

### 思考强度

小浣熊不认 OpenAI 的 `reasoning_effort`，认私有字段 `raccoon_thinking_level`（`level_1` … `level_5`），且**每个模型只发布其中几档**：例如 `sn-qwen4-max` 是 `level_1/3/5`，`sn-sensenova-6-8-flash-lite` 是 `level_1/2/4/5`。目录的 `params.raccoon_thinking` 会带厂商自己的标签，插件直接读取。

| effort | 档位 | 强度 |
|---|---|---|
| `minimal` | `level_1` | Minimal · 最低 |
| `low` | `level_2` | Low · 低 |
| `medium` | `level_3` | Medium · 中 |
| `high` | `level_4` | High · 高 |
| `max` | `level_5` | Max · 最高 |
| `off` | — | off · 关闭（仅当模型 `can_disable`） |

模型没有该档时**向上取不低于请求档的最低一档**，只有超过最高档才回落到它能给的最高档（`level_1/3/5` 上是 `1、3、3、5、5`，`level_1/2/4/5` 上是 `1、2、4、4、5`）。`reasoning_effort` 本身不转发。`off` 的做法是不发档位、交给模型默认值：目录默认 `off` 的模型因此不思考，本来就会思考的模型仍然思考。

### reasoning 别名兼容

仅在 chat-completions 路径（流式或非流式）上，对 `sn-sensenova-6-8-flash-lite`、`sn-sensenova-6-8-flash`、`sn-sensenova-6-8-flash-p` 三个精确 id（按重映射后的上游 id 判定，所以公开 slug `sensenova-6.8-flash-lite` 同样命中），当 `assistant` 消息同时带 `reasoning` 和 `reasoning_content` 时只删 `reasoning`、保留 `reasoning_content`（magpie#7668）。单独的 `reasoning` 是真实思考文本，保留不动；user/tool 消息、其它模型和其它路径原样通过。

## 登录与续期

`magpie plugin login raccoon` 提供四种方式：

1. 浏览器 OAuth 登录：使用 `desktop_callback=loopback`，随机 64 位 hex state，监听 `http://127.0.0.1:<port>/auth/callback`，只接受匹配的 host、GET 路径和 state。授权成功、拒绝、换票失败或 10 分钟超时会关闭监听；成功页只在换票成功后显示，不含 code 或 token，并禁用缓存。远程浏览器够不到本机 loopback 时，可回到手动入口粘贴最终回调链接。
2. 桌面端登录态：只读读取本机小浣熊客户端保存的 `auth.json`（新版 `<profile>/agent/config/auth.json`，macOS 为 `~/Library/Application Support/office-raccoon`，Windows 为 `%USERPROFILE%\.office-raccoon`；旧版 `~/.box-agent/config/auth.json`），不写入、不动用桌面端的 refresh token。桌面席位把自己的 token 记在自己的账号记录里：客户端里同一账号换成新 token 时会跟着更新，换成别的账号时不会拿到别的账号的凭据或积分，token 被拒后提示重新登录。桌面客户端登录第二个账号会让第一个账号的会话在厂商侧失效，两个可用账号请用浏览器方式各登录一次。
3. 手动粘贴回调或 Token：粘贴 `office-raccoon://auth/callback?code=...` 完整回调，或直接贴 `access_token` / JSON token 对；普通授权网页地址和单独授权码不能代替完整回调。
4. 手机号 + 密码：只用密码接口登录一次，只保留 access token，不保存密码。密码登录不返回 refresh token，token 过期后需要重新登录。

- 自动续期：浏览器登录账号在过期前 5 分钟（`refreshLead`）由 magpie 调用 `auth.refresh`；同一进程内并发续期合并为一次请求（single-flight）；桌面席位不续期。续期失败时未保存的 refresh token 不会写回，账号不会因短暂 5xx 被误删。
- 同 Token 不算续期：浏览器登录的 refresh token 就是 access token，`/refresh` 会原样返回同一个 token（到期时间不变）。这种响应不写回存储、不算续期，`auth.refresh` 返回空，token 用到到期为止；到期后续期、用量卡片与请求都报登录到期，提示重新登录。
- 登录状态回报：用量读取成功返回 `signIn: "renewed"`（宿主据此清掉之前标的「已退出」），失败返回 `kept` 或 `expired`；签到成功同样带 `renewed`，失败带 `kept` 或 `expired`；所有 `X-Magpie-Sign-In` 响应头按是否真的续期到新 token 给 `renewed` / `kept` / `expired`。
- 账号显示名：读取 `/api/web/auth/v1/user_info` 里的手机号并打码为 `138****8000`（每个 token 一次、6 小时 TTL 缓存，失败不影响登录），`accountId` 保持稳定不变。

## 额度

- 积分余额接口 `GET /api/web/points/v1/balance`；遇到 403 时改从 `GET /api/web/office/v3/setting_info` 读可用积分（这里读不到 `daily_points`，卡片只显示 Credits）。套餐接口读不到时不显示套餐，而不是当作 Free。
- 非 Pro 账号的套餐名上报 `Credits`（按积分余额计费），不报 `Free`：厂商返回 `pro_enable=false`、`active_plan.type="none"`，插件以前把它写成 `Free`，magpie 的 `FreePlan` 见计划名含 free 就当成免费计划，在 `expiring`（Free quota by expiry）/ `free-cheap` 路由下给座位打 `free`，界面显示「免费 · 不花额度」，但每笔调用照常按模型倍率扣积分。模型是否免费只由目录里 `billing_effective_multiplier`（缺省用 `billing_multiplier`）为 0 决定，用在模型自己的 `free` 字段上。
- **每日池**（`Daily pool`，`daily_points`）：每天 300 分、每份存 7 天，与其余窗口同向显示「已用 / 上限」。上限取收入账单里未过期的每日发放面值之和（当天未领取时是 6 笔 = 1,800，不是 7 笔）；账单说明不了时退回厂商规则的 2,100。按「先到期先扣」推算即将过期时间与届时作废量；用完的一笔跳过。每日池只作明细（`aside`），路由判断看旁边的聚合 Credits 窗口，Credits 也带同一个即将过期时间。
- 收入账单从官方桌面端读取的 `GET /api/web/points/v2/bills` 读（`type=income`，按 `next_cursor` 逐页读）；`/points/v1/bills` 对 oauth 登录态一律 403，只在 v2 拒绝时才退回去读。
- 余额比账单里未过期的发放额度略多（10% 以内）时，以这批发放期间见过的最高余额作总额；有新的发放或发放过期时重新计。余额快照默认存到 magpie 配置目录的 `raccoon-top-balance.json`，可用 `RACCOON_TOP_BALANCE_FILE` 覆盖。

## 签到与领取页

- 签到调用官方客户端打开时也会调用的 `setting_info`，结果以收入账单为准：出现新的发放记为已领取；存在当日（北京时间）的 `daily_grant` 记为已签到；当日没有则显示「今日每日积分未入账」而不是已签到，30 分钟后再查；账单读不到时记为失败，稍后重试，不会显示已签到。支持首次桌面端 `+3000` 积分登录奖励与仍自动发放账号的 `+300` 积分/天。
- 每日积分需手动领取（#2211）：小浣熊不自动发放每日积分，要在北京时间当天 24:00 前在小浣熊里手动领取并完成阿里云人机验证。插件**默认在签到里静默自动领取**：在官方域名（`www.xiaohuanxiong.com`）用隐藏无窗口 Edge/Chrome 打开页面，先拒绝无痕验证的第一次回调逼出滑块，用拟人轨迹拖过后取得滑块票据，再由 Node 用本账号 token 提交；不弹窗口，账号 token 也不进入浏览器。成功时签到返回 `claimed`（`每日积分 +N`）或 `done`（`今日每日积分已领取`）。自动领取失败，或设置 `RACCOON_AUTO_CLAIM=0/false/off/no` 时，回落到可见领取页并如实回报 `captcha`。当天积分仍待领取（`daily_point_claim` 为 `claimable`）时，即使已到账一笔桌面端首次登录奖励（或当日发放），签到也回报 `captcha` 并带上已到账的 `credit` 与领取提示，不会只报 `claimed` 让提示藏在悬浮里。相关环境变量：

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_AUTO_CLAIM` | 开启 | 设 `0` / `false` / `off` / `no` 关闭静默自动领取，只保留可见领取页 |
| `RACCOON_CAPTCHA_BROWSER` | 自动探测 | 指定 Edge/Chrome 可执行文件路径 |
| `RACCOON_AUTO_CLAIM_TIMEOUT_MS` | `90000` | 自动领取总预算毫秒（夹在 15000–180000） |

- 领取页保留作回落：`captchaCheckIn` 如实回报 `captcha` 结局并写明领取位置，**插件不替人解验证码**，不会假装成功。magpie 的签到通知会把原因里的 URL、查询串、IP 和域名删掉并截到 100 字（`checkinReason`），所以消息里不放本机地址：领取页已自动打开时写「领取页已在浏览器打开，拖一次滑块就领取」，没打开时写「也可在 magpie 小浣熊卡片点「领取每日积分」」。
- 用量卡片的「领取每日积分」按钮（#2290）：点击后只在用户浏览器里打开 `https://xiaohuanxiong.com/work`，由小浣熊自己的网页弹出领取卡片、运行验证码；插件不为它发任何请求。收入账单里出现当日的 `daily_grant` 或跨入次日，按钮消失。
- 本机领取页（`ensureClaimPage` / `claimPageUrl`）：只监听 `127.0.0.1`（端口 3470–3474，优先复用 `raccoon-claim-page.json` 里的 port + key，重启后旧链接仍可打开），随机 18 位 hex key，HTML 里不含任何 token。只把浏览器验证得到的 `captcha_param` 连同本账号 token 提交给 `/api/web/points/v2/daily-claim/prepare` 与 `/api/web/points/v2/daily-claim`。验证码 SDK 由浏览器从 `o.alicdn.com` 加载，不随包内置，离线不可用。
- 自动打开浏览器默认开启；不设时段门（签到回落在北京时间 0 点后，正是需要它的时候），只在 6 小时内既未打开也未看过领取页时才自动打开。设置 `RACCOON_CLAIM_PAGE_AUTO_OPEN=0`（`false` / `off` / `no` 同样有效）可关闭自动打开，领取页仍在本机提供。领取页报错同样经过脱敏。

## 安装与测试

仓库是私有的，访问仓库的 git 客户端需要具备对应 GitHub 授权，例如先执行 `gh auth login`。

```bash
magpie plugin add github:magpie-provider-Zey/magpie-raccoon-auth
magpie plugin login raccoon
```

离线测试与检查：

```bash
node --test                 # 离线 mock 测试
node scripts/check.mjs      # 静态检查 + 实跑测试，输出 CHECK_OK
node --check index.mjs auto-claim.mjs opencode.mjs opencode2.mjs src/*.mjs scripts/*.mjs
```

- 测试全部使用 mock `fetch` / `ReadableStream` / 临时目录，不访问真实上游、不打开浏览器、不需要真实账号或凭据。
- `scripts/check.mjs` 检查 package 元数据、必需文件（含 `auto-claim.mjs`）、全部 `.mjs` 语法、旧 claim-page 与新行为标记、模型元数据（公开 id 含于显示名、1M 归一、<1M tag ≤16 字、兜底目录不含旧 id）、非测试文件里没有真实凭据/完整手机号/明文日志、README 关键说明（含 `RACCOON_AUTO_CLAIM` / `RACCOON_CAPTCHA_BROWSER` / `RACCOON_AUTO_CLAIM_TIMEOUT_MS`、公开模型 id 与上下文/tag 规则），并实跑 `node --test`（强制 0 失败、至少 40 项）。任何一项失败都会以非 0 退出。
- CI 在 `.github/workflows/test.yml` 中运行语法检查、`node --test` 与 `node scripts/check.mjs`。

## 目录结构

```text
index.mjs             auth、loader、usage、checkin、models 钩子与主要逻辑
auto-claim.mjs        静默自动领取每日积分（隐藏浏览器滑块票据 + 官方 API）
opencode.mjs          OpenCode 旧入口
opencode2.mjs         OpenCode 2.x 入口
src/redact.mjs        凭据 / 手机号脱敏（redactText / redactHeaders）
scripts/check.mjs     静态检查 + 测试套件守卫
tests/models-thinking.test.mjs       模型目录、思考档位、能力字段
tests/echo-sse.test.mjs              响应回显、SSE 逐行处理与超时
tests/errors-redact.test.mjs         错误分类、冷却与脱敏
tests/auth-claim.test.mjs            登录、续期单飞、签到与领取页
tests/catalog-resilience.test.mjs    目录 single-flight / last-good / stale
tests/loader-reliability.test.mjs    loader 端到端失败路径
tests/model-ids.test.mjs             公开模型 id、目录解析与回显归一
tests/model-limits-availability.test.mjs  上下文 1M/tag、权限过滤、账号隔离与回显
tests/auto-claim.test.mjs            静默自动领取默认值、轨迹与回落
tests/renewed-state.test.mjs         同 token 不算续期、登录状态回报与待领取签到
tests/opencode2.test.mjs             OpenCode 2.x 请求包装（method / body / signal）
assets/icon.png       插件图标
.github/workflows/test.yml   CI：语法检查与测试
```

## 已知限制

- 本地冷却（429 默认 60 秒、风控 403 10 分钟、封顶 30 分钟）保存在宿主进程内存里，重启即清；`200109` 的 3 小时休息仍由 magpie 按 `resets_at` 管理。跨宿主进程不共享冷却。
- 首包 / 首块 / 空闲超时只作用于流式请求；非流式 JSON 请求保持原有行为。
- 回显始终改写为请求的公开模型 id；目录里没有的新模型若请求方给出未知 id，会按请求的 id 回显；已知模型（含 `api.id` / 旧 `sn-` 别名 / 显示名输入）统一回显目录公开 id，不泄漏上游 raw id。
- 目录里的权限 / 套餐字段名若与插件识别的 `visible` / `hidden` / `available` / `permission` / `status` / `plan` / `pro_only` 等不一致，可能不会被过滤；此时只保证不请求匿名目录与过滤为空时回退原目录。
- 静默自动领取依赖本机 Edge/Chrome；找不到浏览器或没有桌面环境时会回落到可见领取页。隐藏浏览器用 `--headless=new` 启动并带 `--edge-skip-compat-layer-relaunch` 与 `--disable-sync`（Edge 兼容层重启会让启动的子进程退出、浏览器换 PID 继续监听同一调试端口）；判断浏览器是否起来看调试端口而不是子进程，清理用 CDP `Browser.close` 关掉端口上的浏览器再删临时配置目录。阿里云小浣熊若调整 SceneId、风控策略或滑块 DOM，需要更新 `auto-claim.mjs` 里的常量与选择器。
- 领取页的阿里云验证码 SDK 由浏览器从 `o.alicdn.com` 加载，离线不可用；领取页不会也不需要在本机保存厂商 token。
- `RACCOON_CLAIM_PAGE_AUTO_OPEN` 关闭只影响自动开标签页，不会停止插件提供领取页。
- 每日池的到期批次按「先到期先扣」估算，不是官方财务值；账单缺到期日、页数超限或任一页失败时会回退。
- 桌面端登录态为只读席位；桌面客户端登录第二个账号会让第一个账号会话失效，两个可用账号请分别用浏览器登录。
- 手机号 + 密码登录不返回 refresh token，过期后需要重新登录。
- 平台协议来自桌面端静态分析，上游变更可能导致失效。

## 许可与来源

MIT，见 [NOTICE.md](NOTICE.md)；修改与参考来源、上游 commit 见 NOTICE。变更记录见 [CHANGELOG.md](CHANGELOG.md)。
