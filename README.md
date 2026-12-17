<div align="center">

<img src="assets/icon.png" width="112" alt="商汤小浣熊">

# 商汤小浣熊 for magpie

### 每日积分改手动领之后：四种登录方式、13 个模型按目录同步，签到静默自动领取，失败回落到领取页。

[![version](https://img.shields.io/badge/version-0.1.34-111111)](CHANGELOG.md)
[![channel](https://img.shields.io/badge/channel-Raccoon%20web-2f81f7)](#通道)
[![models](https://img.shields.io/badge/models-13-6ea8fe)](#模型目录)
[![tests](https://img.shields.io/badge/tests-118%20pass-2ea44f)](tests)
[![license](https://img.shields.io/badge/license-MIT-111111)](NOTICE.md)

<sub>私人仓库 · 仅限受邀成员使用 · 基于 <code>magpie-community/plugins</code> packages/raccoon 0.1.34 · 维护 <a href="https://github.com/Zey0829">Zey0829</a></sub>

</div>

---

> 非官方插件，与商汤科技 / 小浣熊（`xiaohuanxiong.com`）没有隶属或合作关系。
> 私人仓库，请勿外传或公开分发。

把 [magpie](https://usemagpie.ai)（同时兼容 OpenCode）接到商汤小浣熊（SenseTime Raccoon）。provider id 为 `raccoon`，包名 `@magpie-community/opencode-raccoon-auth`：聊天走小浣熊网页端同一套 OpenAI 兼容接口，模型目录实时同步，积分、签到与每日领取都按网页端行为对齐。

## 通道

- 入口基址：`https://xiaohuanxiong.com/api/web/llm/v2`，聊天走 `chat/completions`，模型目录走 `model_catalog`。可用 `RACCOON_MAIN_SITE_URL`、`RACCOON_LLM_BASE_URL`、`RACCOON_AUTH_API_BASE` 覆盖主站与接口地址。
- 桌面客户端伪装：聊天请求带小浣熊桌面客户端 1.3.0 的请求头（客户端内置 openai-python 2.8.0 的 `User-Agent: AsyncOpenAI/Python 2.8.0` 与 `X-Stainless-*`，以及 `x-client-name`、`x-client-platform`、`x-client-version`、`x-client-os-version`、`x-client-channel: official`），不带宿主或 agent 自己的请求头。
- 会话与轮次：每个聊天请求带 `X-RACCOON-Call-Kind: session_turn`、`X-RACCOON-Session-ID` 与 `X-RACCOON-Turn-ID`。宿主给了会话 id 时直接使用（`x-magpie-raccoon-session` 或宿主会话）；没有时由账号和首条用户消息派生，同一会话的每一轮使用同一个 id，轮次 id 每轮更新。
- 响应回显：JSON/SSE 响应里的 `model` 只在等价回声（大小写、首尾空白、`raccoon/` 前缀）、已知槽位名（`raccoon` / `default` / `auto`）或同一目录模型的另一个已知名字（公开 slug、旧 `sn-` 别名与显示名）时改写，并统一归一为目录公开 id（`deepseek-v4.1-flash-1214` / `kimi-k3.1-pro`）；即使宿主把 `api.id`（上游 `sn-` id，如 `sn-deepseek-v4-1-flash-1214`）当作 `body.model` 传入，回显与 magpie `served` 也是公开 slug。其它未知值（包括真实换模型）原样透传，不掩盖上游换模型。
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
| 其它 429 | 解析 `Retry-After`（秒数、`retry-after-ms` 或 HTTP 日期）并回写数字秒数；记本地账号冷却（默认 60 秒、封顶 30 分钟），冷却期内直接回 429 `account_cooldown`，不再向上游发请求 |
| 5xx / 超时 / 取消 / 网络 | 5xx 保留状态并附中文提示；流式超时 504 `upstream_timeout`；调用方取消 499 `request_aborted`；其它网络错误 502 并附中文提示 |

- 脱敏：`src/redact.mjs` 会掩盖 Bearer / Basic / JWT / `sk-*` 等 key、`access_token`、`refresh_token`、`id_token`、`secret`、`password`、`authorization`、`cookie` 字段、URL 编码字段与完整手机号；错误响应、错误日志、`maskSaid` / `replySaid` / `vendorSaid` 与领取页报错都经过脱敏。

## 模型目录

- 目录接口 `GET /api/web/llm/v2/model_catalog` 按账号实时同步（当前 13 个模型，含默认 `raccoon-chat-ml-5-5`），展示上下文、最大输出、视觉/思考能力、积分倍率与限免（`Free`）标识。
- 缓存 10 分钟，同 origin 并发 single-flight；TTL 过期且上游失败时返回上次成功目录并标记 `stale`（失败不写缓存，下一次仍重试上游）；没有 last-good 时回退到 10 个内置兜底模型。
- 暴露示例（magpie 路由里的全名）：`raccoon/kimi-k3.1-pro`、`raccoon/deepseek-v4.1-flash-1214`。这两个目录模型对外用与显示名一一对应的公开 id（`kimi-k3.1-pro`、`deepseek-v4.1-flash-1214`），上游真实 `sn-` id 保留在 `apiId` / `runtimeModel.api.id`；旧 `sn-kimi-k3-1-pro` / `sn-deepseek-v4-1-flash-1214` 仍作为请求别名兼容，不出现在模型表里。

常见模型（以账号实时目录为准）：

| 模型 id | 显示名 | 上下文 | 思考档位 |
|---|---|---|---|
| `raccoon-090dd3` | Raccoon-Work | 1,000,000 | minimal–max |
| `raccoon-19b265` | Raccoon-Work-260817-A | 1,000,000 | minimal–max |
| `raccoon-405a1c` | Raccoon-Work-260817-B | 1,000,000 | minimal–max |
| `raccoon-chat-ml-5-5` | Raccoon Chat (默认) | 180,000 | 由目录决定 |
| `sn-sensenova-6-8-flash` | SenseNova-6.8-Flash | 256,000 | minimal–max |
| `sn-sensenova-6-8-flash-lite` | SenseNova-6.8-Flash-Lite | 256,000 | off + minimal–max |
| `sn-qwen4-max` | Qwen4-Max | 1,000,000 | off + minimal–max |
| `sn-glm-5-3` | GLM-5.3 | 1,000,000 | minimal–max |
| `sn-glm-5-3-flash` | GLM-5.3-Flash | 1,000,000 | minimal–max |
| `kimi-k3.1-pro` | Kimi K3.1 Pro | 1,000,000 | minimal–max |
| `sn-deepseek-v4-1-flash-1017` | DeepSeek-V4.1-Flash-1017 | 1,000,000 | off + minimal–max |
| `deepseek-v4.1-flash-1214` | DeepSeek V4.1 Flash 1214 | 1,000,000 | 按目录 |

> 上表列出常见 12 个；完整 13 个模型以账号实时目录为准。`kimi-k3.1-pro` 与 `deepseek-v4.1-flash-1214` 的上游 id 分别是 `sn-kimi-k3-1-pro` 与 `sn-deepseek-v4-1-flash-1214`。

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

模型没有该档时**向上取最近的一档**，只有超过最高档才回落到它能给的最高档（`level_1/3/5` 上是 `1、3、3、5、5`，`level_1/2/4/5` 上是 `1、2、4、4、5`）。`reasoning_effort` 本身不转发。`off` 的做法是不发档位、交给模型默认值：目录默认 `off` 的模型因此不思考，本来就会思考的模型仍然思考。

### reasoning 别名兼容

仅在 chat-completions 路径（流式或非流式）上，对 `sn-sensenova-6-8-flash-lite`、`sn-sensenova-6-8-flash`、`sn-sensenova-6-8-flash-p` 三个精确 id，当 `assistant` 消息同时带 `reasoning` 和 `reasoning_content` 时只删 `reasoning`、保留 `reasoning_content`（magpie#7668）。单独的 `reasoning` 是真实思考文本，保留不动；user/tool 消息、其它模型和其它路径原样通过。

## 登录与续期

`magpie plugin login raccoon` 提供四种方式：

1. 浏览器 OAuth 登录：使用 `desktop_callback=loopback`，随机 64 位 hex state，监听 `http://127.0.0.1:<port>/auth/callback`，只接受匹配的 host、GET 路径和 state。授权成功、拒绝、换票失败或 10 分钟超时会关闭监听；成功页只在换票成功后显示，不含 code 或 token，并禁用缓存。远程浏览器够不到本机 loopback 时，可回到手动入口粘贴最终回调链接。
2. 桌面端登录态：只读读取本机小浣熊客户端保存的 `auth.json`（新版 `<profile>/agent/config/auth.json`，macOS 为 `~/Library/Application Support/office-raccoon`，Windows 为 `%USERPROFILE%\.office-raccoon`；旧版 `~/.box-agent/config/auth.json`），不写入、不动用桌面端的 refresh token。桌面席位把自己的 token 记在自己的账号记录里：客户端里同一账号换成新 token 时会跟着更新，换成别的账号时不会拿到别的账号的凭据或积分，token 被拒后提示重新登录。桌面客户端登录第二个账号会让第一个账号的会话在厂商侧失效，两个可用账号请用浏览器方式各登录一次。
3. 手动粘贴回调或 Token：粘贴 `office-raccoon://auth/callback?code=...` 完整回调，或直接贴 `access_token` / JSON token 对；普通授权网页地址和单独授权码不能代替完整回调。
4. 手机号 + 密码：只用密码接口登录一次，只保留 access token，不保存密码。密码登录不返回 refresh token，token 过期后需要重新登录。

- 自动续期：浏览器登录账号在过期前 5 分钟（`refreshLead`）由 magpie 调用 `auth.refresh`；同一进程内并发续期合并为一次请求（single-flight）；桌面席位不续期。续期失败时未保存的 refresh token 不会写回，账号不会因短暂 5xx 被误删。
- 账号显示名：读取 `/api/web/auth/v1/user_info` 里的手机号并打码为 `138****8000`（每个 token 一次、6 小时 TTL 缓存，失败不影响登录），`accountId` 保持稳定不变。

## 额度

- 积分余额接口 `GET /api/web/points/v1/balance`；遇到 403 时改从 `GET /api/web/office/v3/setting_info` 读可用积分（这里读不到 `daily_points`，卡片只显示 Credits）。套餐接口读不到时不显示套餐，而不是当作 Free。
- **每日池**（`Daily pool`，`daily_points`）：每天 300 分、每份存 7 天，与其余窗口同向显示「已用 / 上限」。上限取收入账单里未过期的每日发放面值之和（当天未领取时是 6 笔 = 1,800，不是 7 笔）；账单说明不了时退回厂商规则的 2,100。按「先到期先扣」推算最近过期时间与届时作废量；已用完的一笔跳过。每日池只作明细（`aside`），路由判断看旁边的聚合 Credits 窗口，Credits 也带同一个最近过期时间。
- 收入账单从官方桌面端读取的 `GET /api/web/points/v2/bills` 读（`type=income`，按 `next_cursor` 逐页读）；`/points/v1/bills` 对 oauth 登录态一律 403，只在 v2 拒绝时才退回去读。
- 余额比账单里未过期的发放额度略多（10% 以内）时，以这批发放下见过的最高余额作总额；有新的发放或发放过期时重新计。余额快照默认存到 magpie 配置目录的 `raccoon-top-balance.json`，可用 `RACCOON_TOP_BALANCE_FILE` 覆盖。

## 签到与领取页

- 签到调用官方客户端打开时也会调用的 `setting_info`，结果以收入账单为准：出现新的发放记为已领取；已有今天（北京时间）的 `daily_grant` 记为今日已签到；今天没有则显示「今日每日积分未入账」而不是已签到，30 分钟后再查；账单读不到时记为失败，稍后重试，不会显示已签到。支持首次桌面端 `+3000` 积分登录奖励与仍自动发放账号的 `+300` 积分/天。
- 每日积分改为手动领取（#2211）：自 2026-12-09 起，小浣熊不再自动发放每日积分，要在北京时间当天 24:00 前在小浣熊里手动领取并完成阿里云人机验证。插件现在**默认在签到里静默自动领取**：在官方域名（`www.xiaohuanxiong.com`）用隐藏无窗口 Edge/Chrome 打开页面，先拒绝无痕验证的首轮回调逼出滑块，用拟人轨迹拖过后取得滑块票据，再由 Node 用本账号 token 提交；不弹窗口，账号 token 也不进入浏览器。成功时签到返回 `claimed`（`每日积分 +N`）或 `done`（`今日每日积分已领取`）。自动领取失败，或设置 `RACCOON_AUTO_CLAIM=0/false/off/no` 时，回落到可见领取页并如实回报 `captcha`。相关环境变量：

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `RACCOON_AUTO_CLAIM` | 开启 | 设 `0` / `false` / `off` / `no` 关闭静默自动领取，只保留可见领取页 |
| `RACCOON_CAPTCHA_BROWSER` | 自动探测 | 指定 Edge/Chrome 可执行文件路径 |
| `RACCOON_AUTO_CLAIM_TIMEOUT_MS` | `90000` | 自动领取总预算毫秒（夹在 15000–180000） |

- 领取页仍保留作回落：`captchaCheckIn` 如实回报 `captcha` 结局并写明领取位置，**插件不替人解验证码**，不会假装成功。
- 用量卡片的「领取每日积分」按钮（#2290）：点击后只在用户浏览器里打开 `https://xiaohuanxiong.com/work`，由小浣熊自己的网页弹出领取卡片、运行验证码；插件不为它发任何请求。收入账单里出现今天的 `daily_grant` 或到了第二天，按钮消失。
- 本机领取页（`ensureClaimPage` / `claimPageUrl`）：只监听 `127.0.0.1`（端口 3470–3474，优先复用 `raccoon-claim-page.json` 里的 port + key，重启后旧链接仍可打开），随机 18 位 hex key，HTML 里不含任何 token。只把浏览器验证得到的 `captcha_param` 连同本账号 token 提交给 `/api/web/points/v2/daily-claim/prepare` 与 `/api/web/points/v2/daily-claim`。验证码 SDK 由浏览器从 `o.alicdn.com` 加载，不随包内置，离线不可用。
- 自动打开浏览器默认开启；仅在北京时间 05:00–23:00 之间、且 6 小时内既未打开也未看过领取页时才自动打开。设置 `RACCOON_CLAIM_PAGE_AUTO_OPEN=0`（`false` / `off` / `no` 同样有效）可关闭自动打开；领取页和签到消息里的本机地址仍然可用。领取页报错同样经过脱敏。

## 安装与测试

仓库是私有的，本机 git 需要具备对应 GitHub 授权，例如先执行 `gh auth login`。

```bash
magpie plugin add github:magpie-provider-Zey/magpie-raccoon-auth
magpie plugin login raccoon
```

离线测试与检查：

```bash
node --test                 # 8 个测试文件，118 项，离线 mock（仅真机探针会打开无窗口浏览器）
node scripts/check.mjs      # 静态检查 + 实跑测试，输出 CHECK_OK
node --check index.mjs auto-claim.mjs opencode.mjs opencode2.mjs src/*.mjs scripts/*.mjs
```

- 测试全部使用 mock `fetch` / `ReadableStream` / 临时目录，不访问真实上游、不打开浏览器、不需要真实账号或凭据。
- `scripts/check.mjs` 检查 package 元数据、必需文件（含 `auto-claim.mjs`）、全部 `.mjs` 语法、旧 claim-page 与新行为标记、非测试文件里没有真实凭据/完整手机号/明文日志、README 关键说明（含 `RACCOON_AUTO_CLAIM` / `RACCOON_CAPTCHA_BROWSER` / `RACCOON_AUTO_CLAIM_TIMEOUT_MS` 与两个公开模型 id），并实跑 `node --test`（强制 0 失败、至少 40 项）。任何一项失败都会以非 0 退出。
- CI 在 `.github/workflows/test.yml` 中运行语法检查、`node --test` 与 `node scripts/check.mjs`。

## 目录结构

```text
index.mjs             auth、loader、usage、checkin、models 钩子与主要逻辑
auto-claim.mjs        静默自动领取每日积分（隐藏浏览器滑块票据 + 官方 API）
opencode.mjs          OpenCode 旧入口
opencode2.mjs         OpenCode 2.x 入口
src/redact.mjs        凭据 / 手机号脱敏（redactText / redactHeaders）
scripts/check.mjs     静态检查 + 测试套件守卫
tests/models-thinking.test.mjs       模型目录、思考档位、能力字段（15 项）
tests/echo-sse.test.mjs              响应回显、SSE 逐行处理与超时（21 项）
tests/errors-redact.test.mjs         错误分类、冷却与脱敏（20 项）
tests/auth-claim.test.mjs            登录、续期单飞、签到与领取页（17 项）
tests/catalog-resilience.test.mjs    目录 single-flight / last-good / stale（9 项）
tests/loader-reliability.test.mjs    loader 端到端失败路径（14 项）
tests/model-ids.test.mjs             公开模型 id、目录解析与回显归一（16 项）
tests/auto-claim.test.mjs            静默自动领取默认值、轨迹与回落（6 项）
assets/icon.png       插件图标
.github/workflows/test.yml   CI：语法检查与测试
```

> 各文件用例数按当前 `node --test` 合计 118 项（以实际输出为准）。

## 已知限制

- 本地冷却（429 默认 60 秒、风控 403 10 分钟、封顶 30 分钟）保存在当前宿主进程内存里，重启即清；`200109` 的 3 小时休息仍由 magpie 按 `resets_at` 管理。跨宿主进程不共享冷却。
- 首包 / 首块 / 空闲超时只作用于流式请求；非流式 JSON 请求保持原有行为。
- 回显映射依赖内置模型表与当前目录；目录里没有的新模型若上游返回未知 id，会原样透传；已知模型（含 `api.id` / 旧 `sn-` 别名输入）统一回显目录公开 id。
- 静默自动领取依赖本机 Edge/Chrome；找不到浏览器或没有桌面环境时会回落到可见领取页。阿里云小浣熊若调整 SceneId、风控策略或滑块 DOM，需要更新 `auto-claim.mjs` 里的常量与选择器。
- 真实“未领取日”的自动领取成功响应（HTTP 200 / `code:0` / `granted_points:300`）未在真机观察；2026-12-17 真机探针只验证了当天已领时的 HTTP 409 / `1000204 already_claimed`。宿主机内整轮签到耗时（模块预算 90 秒）未测。
- 领取页的阿里云验证码 SDK 由浏览器从 `o.alicdn.com` 加载，离线不可用；领取页不会也不需要在本机保存厂商 token。
- `RACCOON_CLAIM_PAGE_AUTO_OPEN` 关闭只影响自动开标签页，不会停止插件提供领取页。
- 每日池的到期批次按「先到期先扣」估算，不是官方财务值；账单缺到期日、页数超限或任一页失败时会回退。
- 桌面端登录态为只读席位；桌面客户端登录第二个账号会让第一个账号会话失效，两个可用账号请分别用浏览器登录。
- 手机号 + 密码登录不返回 refresh token，过期后需要重新登录；Linux 下自动打开浏览器未验证。
- 2026-12-17 第三轮的改动（错误分类、冷却、脱敏、SSE 超时、目录 stale、领取页开关）只经过离线 mock 验证；第四轮公开模型 id 与第六轮回显归一同样只由离线单元测试覆盖，未在 Magpie 桌面前端目检模型卡片与 `usage.jsonl` 的 `served`；未重载运行中的 magpie，未向真实上游发请求。
- 平台协议来自桌面端静态分析与真机验证，上游变更可能导致失效。

## 2026-12-17 第四至六轮改动（公开模型 id、静默自动领取、回显归一）

### 公开模型 id（r4）

Magpie 前端在显示名的字母数字串里找不到模型 id 的字母数字串时，会把原始 id 以灰色小字露在名字旁边。两个目录模型的公开 id 改为与显示名一一对应的 slug；上游真实 `sn-` id 保留在 `apiId` / `runtimeModel.api.id`，旧 `sn-` id 仍作为请求别名兼容（不列在模型表里）：

| 上游目录 id（仍发给厂商） | 对外公开 id | 显示名 |
|---|---|---|
| `sn-deepseek-v4-1-flash-1214` | `deepseek-v4.1-flash-1214` | `DeepSeek V4.1 Flash 1214` |
| `sn-kimi-k3-1-pro` | `kimi-k3.1-pro` | `Kimi K3.1 Pro` |

- `parseCatalog` 输出公开 `id`、`apiId` 与选定显示名，其他 11 个模型与元数据保持原样；`configModels` / `runtimeModel` / `provider.models` 对外用公开 id；loader 把公开 slug 与旧 `sn-` 别名（含 `raccoon/` 前缀）改回上游 `sn-` id 再发，未知模型透传；`thinkingOf` 同时认新旧 id。
- 新增 `tests/model-ids.test.mjs`。

### 静默自动领取每日积分（r5）

- 阿里云验证码场景 `1pkmy0x3` 是无痕验证：首轮回调返回的票据会被小浣熊后端一律回 `1000201 captcha_invalid`，必须先拒绝首轮回调让滑块出现，再拖滑块拿第二张票据。之前的实现把第一次回调当成通过，滑块从未出现。
- 新增 `auto-claim.mjs`（零 npm 依赖）：在 `--headless=new`、`windowsHide` 的临时 Edge 配置目录打开 `https://www.xiaohuanxiong.com/work?lang=zh`，第一次 `captchaVerifyCallback` 返回 `{captchaResult:false, bizResult:false}` 逼出滑块，用 CDP 拟人轨迹（800–1200ms、约 90–115 点）拖到右端取得滑块票据；Node 侧调 `daily-claim/prepare` 与 `daily-claim`，`1000201` 重试（最多 4 次、总预算 90 秒），`1000204` / HTTP 409 视为今日已领取；结束时按自己的子进程 PID 清理浏览器并删除临时配置目录。
- 浏览器里不放任何账号 Cookie 或 token；token 只在 Node 侧发给官方 API。
- `performCheckIn` 在 `claimable` 时先调用 `autoClaimToday`：返回 `claimed` 清掉待领取状态并记 `claimed`（`每日积分 +N`）；返回 `already_claimed` 清掉待领取状态并记 `done`；关闭或失败回落到可见领取页 `captchaCheckIn`，仍如实返回 `captcha`。
- 新增 `tests/auto-claim.test.mjs`（6 项）。真机探针（2026-12-17，账号当天 11:46 已领）：无窗口 Edge 拿到滑块票据后 `daily-claim` 返回 HTTP 409 / `1000204 already_claimed`，证明票据被服务端接受；真实未领取日的成功响应未验证。

### 响应 model 回显归一为目录公开 id（r6）

- 根因：magpie 传给插件 loader 的 `body.model` 是 `api.id`（上游真实 id，如 `sn-deepseek-v4-1-flash-1214` / `sn-kimi-k3-1-pro`）；loader 之前把原始 `requestedModel` 直接交给 `rewriteSseModel`，上游回显同值时 `servedEchoModelFor` 返回 null，非流式 JSON 与 SSE 响应的 `model` 保留上游原始 id，magpie `usage.jsonl` 的 `served` 也变成原始 id。
- 修复：新增 `echoModelId(value)`（经 `publicModelId` 归一），`servedEchoModelFor` 与 loader 传入 `rewriteSseModel` 的目标统一为目录公开 id（`deepseek-v4.1-flash-1214` / `kimi-k3.1-pro`）；未重映射的模型原样返回（如 `sn-glm-5-3`）。出站映射 `requestModelRemap` 与思考档位逻辑不变；真正不同的模型仍原样透传。
- 测试：`tests/model-ids.test.mjs` 与 `tests/echo-sse.test.mjs` 增加 `apiId` 非流式 / 流式回显公开 id、真实换模型放行用例；`node --test` 共 118 项全过；`scripts/check.mjs` 增加 `function echoModelId` 标记。

## 许可与来源

MIT，见 [NOTICE.md](NOTICE.md)；修改与参考来源、上游 commit 见 NOTICE。变更记录见 [CHANGELOG.md](CHANGELOG.md)。
