# 多线程 · coopanion-world-threads

[![CI](https://github.com/ZhuJi-255215189/coopanion-world-threads/actions/workflows/ci.yml/badge.svg)](https://github.com/ZhuJi-255215189/coopanion-world-threads/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-2F7D5B.svg)](LICENSE)

> **Threads for Coopanion** — parallel background lanes for the desktop pet, with an always-idle spare. A Cortico World extension (API 6). 中文说明为主，见下。

![架构](docs/architecture.svg)

给 Coopanion 桌宠一套并行的后台线程：一条在干活时，另一条还能顺便接话；同时有两件事在跑时自动开第三条；池子**始终至少留一条空闲线程**接新消息。

线程分两档，派活时选：

- `think`（默认）：只思考、只写文字。
- `work`：在指定目录里读文件、写文件、改文件、列目录、按内容搜索、跑 PowerShell。**读不到 `.env`、密钥、凭据，碰不到键鼠和外发通道。**

- 扩展类型：Cortico World（`kind: "world"`，API 6）
- 依赖：Coopanion 0.2.x（本机在 0.2.18 上验证）
- 不改 Core、不改 Persona、不改桌面宠物 World；装/卸都不动应用文件
- 自带一块实时线程池面板：看得见每条线程的档位、目录、步骤与最近工具，能一键降级或停掉

## 它解决什么

Cortico 的桌宠只有一个「主 session」：主循环一次处理一批事件，长任务（写东西、整理、比较、想方案）会把这条唯一的思路占住，期间对方插一句话，就只能打断或等。

这个扩展把这类活交给**后台线程**：每条线程有自己的上下文、自己的模型调用，彼此并行；干完活把结果作为一条事件交回主 session，桌宠再用自己的口吻说出来。主 session 于是能一直空着陪人说话。

thread 0.2 起，线程不再只能「想」：

- 要它读一个现成文件、看一眼目录、按内容找东西、跑条命令、改几行文件，派 `work` 档并给 `cwd`，它真的去读写。
- 只写字、想方案、比较、算，用 `think`，不碰磁盘，也不会多花工具调用的钱。
- `work` 的每一条路径都先解析软链接、再检查是否仍在 `cwd` 内；`.env`、`id_rsa`、`*.pem`、`credentials`、`providers/` 一律拒绝；跑命令时还会剔除进程环境里的密钥变量。

池子的规则见 [DESIGN.md](DESIGN.md)：空闲保底 1 条，两条在忙时开第三条，忙到上限才排队。

## 安装

0. 拿到代码：下载 [Release zip](https://github.com/ZhuJi-255215189/coopanion-world-threads/releases)（推荐），或：

   ```powershell
   git clone https://github.com/ZhuJi-255215189/coopanion-world-threads.git
   cd coopanion-world-threads
   ```

1. 退出 Coopanion（安装本身不依赖退出，但重启后才会加载新扩展）。
2. 在本目录运行（推荐带 `-Enable`，让它在重启时和其他 World 一起挂载）：

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/install.ps1 -Enable
   ```

   `-Enable` 会把 `worlds.threads.enabled` 预先写成 `true`。这样重启时它在启动阶段挂载，不经过运行中激活——运行中激活要等当前回合跑到批末，桌宠正忙时 HTTP 可能先超时（详见下面「启用时机与排障」）。不加 `-Enable` 也可以，装完在扩展页手动打开，尽量挑桌宠空闲的时候。

   脚本会自动找 `data\extensions`（先看 `CORTICO_EXTENSIONS_DIR`，再看 `%LOCALAPPDATA%\Coopanion\data-location.json`），把包放进 `.local\coopanion-world-threads` 并复制到 `node_modules\`，再把依赖写进 `extensions\package.json`。
   也可以显式指定：

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/install.ps1 -ExtensionsDir "D:\Coopanion-Setup-0.2.8\data\extensions" -Enable
   ```

3. 重启 Coopanion。用了 `-Enable` 的话，重启后它已经开着；没加的话，到扩展页把「多线程」打开。

> 说明：依赖写成 `file:./.local/coopanion-world-threads`，包本体在 `.local/`，同时复制一份到 `node_modules/` 供当前装载器读取；以后在 `extensions` 目录跑 `pnpm install` 也能解析到它。更新时重新执行本脚本即可。

## 用起来是什么样

- 「帮我想三个生日礼物点子，预算三百以内」→ `think`：桌宠把这件事交给一条线程，继续说「好，我想想」；它仍然可以陪你聊别的。
- 「读一下 `D:\project\dist\content.js`，告诉我它怎么工作」→ `work` + `cwd`：线程真的去读文件，把摘要带回来。
- 「把这个目录里所有 TODO 找出来，整理成一段」→ `work` + `search_files`。
- 「在这个目录跑 `npm test`，把失败的那几条摘出来」→ `work` + `run_powershell`。
- 两件事同时在跑时，你说第三件 → 自动开第三条线程；池子仍然留一条空闲的。
- 你插一句「她喜欢猫」→ 桌宠把这句话转给正在想礼物的那条线程（`thread_tell`），不打断它手头这一轮。
- 线程干完 → 桌宠收到一条回报，用自己的话说结果；失败也会说清楚卡在哪（模型返回空 / 超时 / 工具报错 / 被取消 / 步骤超限）。work 线程的回报里还会带「已改文件」，主流程能立刻知道自己有没有被盖。
- 没做完的线程（超时、报错、步数到顶）会把**进度记录**交回来：已用几步、读过哪些文件、改过哪些文件、最近工具、中间结果。要接着做，就再派一条并带上 `resume_from`（比如 `thread_ask({ text: '把剩下的做完', resume_from: 't2' })`），新线程会自动带上原任务与进度，并沿用原线程的档位和目录。
- 线程跑到步数上限时不会直接作废：已经做成一些事就自动放宽（每次至少 +8 步，最多两次）；仍做不完，会先交一版中间结果，失败回报里带进度和已改文件清单。

面板里能看到每条线程的档位、工作目录、跑了几步、刚用了什么工具、最近一句，以及排队的活和保底那条空闲线程还在不在。work 线程旁边有「降级」和「停掉」两个按钮：降级后下一步不再使用工具，已读到的内容仍会拿来总结。

## 配置

设置 → 多线程（`worlds.threads`），全部热更新：

| 键 | 默认 | 说明 |
|---|---|---|
| `maxThreads` | 4 | 线程总数上限（含空闲），最多 8 |
| `reserveIdle` | 1 | 空闲保底；会被压到 `maxThreads − 1` |
| `onFull` | `queue` | 满了排队；`borrow` 临时借用保底那条 |
| `allowWork` | `true` | 允许线程使用工具；关掉后所有 work 请求自动降为 think |
| `maxSteps` | 24 | 一条 work 任务最多几步工具调用（1–64）；快用完且有进展时自动放宽，最多两次 |
| `commandTimeoutSec` | 60 | `run_powershell` 的默认超时（5–600 秒） |
| `historyTurns` | 8 | 每条线程带几轮上下文 |
| `maxTokens` | 2048 | 单次回复上限 |
| `temperature` | 0.8 | 线程的温度 |
| `timeoutSec` | 120 | 单次模型调用超时 |
| `endpoint` / `model` / `apiKeyEnv` | 空 | 留空＝跟随当前激活的 provider；也可给线程单独接一个更便宜的端点 |

线程的用量会通过 `reportUsage` 记进 Coopanion 的 usage 账本（标签 `线程 tN`），预算/用量类扩展能看到。work 档每多一步工具调用，就多一次模型请求。

## 边界

- **写文件有保护**：覆盖已存在的文件前必须先 `read_file`；读完之后别处又改过，会拒绝并提示「重新读一遍再写」（也可以传 `expected_mtime` 显式要求时间戳）。线程的完成/失败回报里带「已改文件」清单。
- **work 的边界**：所有工具都在派活时给的 `cwd` 里，路径会先解析软链接再判断，越界直接拒绝。读不到 `.env`、`*.pem`、`id_rsa`、`credentials` 这类文件，也读不到部署的 `providers/` 与线程自己的存档目录；跑命令时拒绝明显在翻密钥文件的命令，并把带 key/token/secret 字样的环境变量从子进程里剔掉。
- **线程仍然不能操作电脑**：看屏幕、点鼠标、敲键盘仍然只能由主 session 的 `pet_cua_*` 工具做。线程也不能发消息（QQ、群、上传）——它们没有这些通道。
- **端点**：默认跟随当前 provider（API Key 型）。没有 secret 的本机端点（如 llamacpp）也能用，不带鉴权；ChatGPT 登录型（OAuth）端点不走这条 HTTP 路径，会提示读不到密钥。work 档需要端点支持工具调用（DeepSeek 的 chat/completions 与 OpenAI 兼容端点都可以）。
- **每条线程单独计费**：并发越多、工具步数越多，单位时间的 token 越多。`maxThreads` 与 `maxSteps` 是花钱的上限。
- **不是操作系统线程**：是同一进程里的并发 async 调用；模型请求在网络上并行，CPU 侧仍然是单线程事件循环。
- **重启会中断运行中的线程**：历史保留，但手头的任务不会自动重跑；重启后线程一律回到 think，要干活重新派 work。
- **线程只看得到人格摘录**：`CONSTITUTION.md` 与 `PARTNER.md` 的前 2600 字，加上自己的对话历史；看不到主 session 的完整上下文。这是刻意的——否则每条线程都会很贵，也会让它们以为自己知道得比实际多。

> 想让「严格 2 件在跑 + 1 条空闲」而不是默认的 3 + 1，把 `maxThreads` 调到 3 即可；第 3 件会排队等空位。

## 本地校验

单元测试（调度器、线程状态机、模型客户端、work 工具的安全边界，不联网）：

```powershell
cd coopanion-world-threads
node --experimental-strip-types --test test/pool.test.mjs test/thread.test.mjs test/model.test.mjs test/workspace.test.mjs
```

dry-mount（用 Cortico 自带的检查器构造 World、查工具与面板声明；先切到应用目录，`--import tsx` 才解析得到）：

```powershell
$App  = 'D:\Coopanion-Setup-0.2.8\resources\app'   # 换成你的安装目录
$Exe  = 'D:\Coopanion-Setup-0.2.8\Coopanion.exe'   # 换成你的可执行文件
$Repo = 'C:\path\to\coopanion-world-threads'       # 换成仓库目录
cd $App
$env:ELECTRON_RUN_AS_NODE = '1'
$env:COOPANION_APP = $App
& $Exe --import tsx --import "file:///$($App -replace '\\','/')/build/cortico/src/extensions/runtime.ts" "$Repo\scripts\verify.mjs"
```

端到端（起一个假的 `/responses` 端点，验证派活、排队、回报、插话、存档，以及 work 线程真读本地文件、拒绝 `.env`、面板降级，不花 token；同样在应用目录下跑）：

```powershell
& $Exe --import tsx --import "file:///$($App -replace '\\','/')/build/cortico/src/extensions/runtime.ts" "$Repo\scripts\e2e.mjs"
```

## 启用时机与排障

- 扩展页里的 `enabled` 是「已挂载」，`config.json` 的 `worlds.threads.enabled` 才是开关；`declared:false` 对扩展 World 是正常的（bot 只声明它自己的渠道，扩展 World 都是选配）。
- 在 App **运行中**打开开关，会走 `Core.mountWorld()`：先 `start()`，再重建 system 前缀。重建要等当前这一批（模型轮、工具、CUA）跑到批末；如果桌宠正在长回合，HTTP 请求可能先超时，日志里要过一会儿才出现 `World 激活状态已改`。这时它往往已经挂上去了，等当前回合结束再看 `/api/worlds`。
- 想避开这段等待：先把 `worlds.threads.enabled` 设为 `true`，再重启 App；启动时它和别的 World 一起挂载，不经过运行中激活（安装脚本的 `-Enable` 就是做这件事）。
- 启动日志按顺序应出现：`多线程：World 启动` → `多线程：线程池已就绪` → `World 已启动: threads`。若第二行缺席，`core.log` 里会有 `多线程：初始化失败` 带着原因。
- work 档不生效时，按顺序看：设置里 `allowWork` 是不是开着；派活回执里的工作目录对不对；`thread_list` 里这条线程是不是 `[work → ...]`；面板里最近工具是 ✓ 还是 ✗（✗ 的原因为工具错误原文，比如「越界」「密钥文件」「目录不存在」）。

## 目录

```
src/pool.ts        纯调度器：空闲保底、复用/新开/排队/借用
src/thread.ts      一条线程：历史、inbox、插话排队、think/work 工具循环、失败分类
src/model.ts       端点解析 + Responses/Chat 调用 + 工具调用 + 用量
src/workspace.ts   work 工具执行器：cwd 限制、敏感文件拦截、读/写/改/列目录/搜索/PowerShell
src/world.ts       World：工具、事件、面板、存档、人格摘录、work 开关
src/config.ts      配置段与默认值
src/ENV_PROMPT.md  写进前缀的使用规则
dist/webui/client.js  线程池面板（纯 ESM，无构建）
```

## 许可

MIT（代码）。`describe.json` 与 `ENV_PROMPT.md` 是同一份 MIT。
