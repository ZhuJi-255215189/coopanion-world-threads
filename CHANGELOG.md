# Changelog

## 0.2.1 — 2026-11-14

- 内容与 0.2.0 相同，只换版本号重发：0.2.0 在 npm 上被占位卡住（registry 返回 409「Cannot publish over previously staged version」，分阶段包里又查不到），只能换号绕过。

## 0.2.0 — 2026-11-14

- **线程有工具了。** `thread_ask` 新增两个可选参数：`profile`（`think` / `work`，默认 `think`）与 `cwd`（work 档的根目录，省略用本体工作区）。
- **work 档工具**：`read_file`、`write_file`、`edit_file`、`list_dir`、`search_files`、`run_powershell`，全部限定在 cwd 内；路径先解析软链接再判断，越界直接拒绝。
- **安全边界**：拒绝 `.env`、私钥、`*.pem`、`credentials`、`providers/` 与线程存档；命令里翻密钥文件同样拒绝；子进程环境剔除 key/token/secret 变量。没有键鼠、没有 QQ/群/上传通道。
- **可观测**：`thread_list` 与面板显示每条线程的档位、cwd、步数、最近工具（成功/失败）、失败类别；失败回报分类为模型返回空 / 超时 / 工具报错 / 被取消 / 步骤超限。
- **面板可降级**：work 线程旁有「降级」，下一步起不再使用工具，已读内容仍用于总结；全局开关 `allowWork` 关掉后所有 work 请求自动降为 think。
- **配置**：新增 `allowWork`（默认 true）、`maxSteps`（默认 8）、`commandTimeoutSec`（默认 60），全部热更新。
- **兼容**：`thread_ask` / `thread_tell` / `thread_stop` / `thread_list` 原参数不变；保底 1 条空闲的规则不变；重启后线程一律回到 think。
- **测试**：单测 32 项（新增 work 工具循环、安全边界、两种协议的工具调用），e2e 25 项（work 真读文件、拒绝 `.env`、面板降级）。

## 0.1.2 — 2026-11-07

- `start()` 立即返回：读档与补保底移到微任务，避免任何同步 I/O / 建线程卡住 World 挂载。
- 初始化、读档、补保底、工具、线程完成/失败都有日志（`多线程：…`），失败不再静默。
- `envPromptVars()` 与四个工具都包了兜底：单个工具异常只回失败回执，不会把整个 World 拖下水。
- `stop()` 逐线程 try/catch，先存档再作废。
- README 增加「启用时机与排障」：运行中启用会等当前回合的批末，HTTP 可能先超时；建议配置开启后重启。

## 0.1.1 — 2026-11-07

- 安装脚本一并复制 `docs/` 与 `CHANGELOG.md`，安装后的包与仓库内容一致。

## 0.1.0 — 2026-11-07

首个版本。

- 线程池：空闲保底 `reserveIdle`（默认 1）、按需增长、`queue` / `borrow` 两种满池策略。
- 工具：`thread_ask`、`thread_tell`、`thread_list`、`thread_stop`。
- 回报事件：`threads.report` / `threads.error`，由主 session 用自己的口吻转述。
- 每条线程独立上下文、独立模型调用；用量经 `reportUsage` 记入部署账本。
- 实时线程池面板：忙/闲/排队、每条线程的状态与最近一句、端点状态、单条停止。
- 端点默认跟随激活的 provider；Responses 优先，404/405 自动退回 Chat Completions。
- 线程存档 `<deployment>/data/threads/state.json`，重启接回历史。
- 测试：17 项单元测试 + 17 项端到端（假端点）+ Cortico dry-mount 检查。
