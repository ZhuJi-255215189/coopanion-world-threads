/**
 * 「多线程」World：给桌宠一套并行的后台线程。
 *
 * 它不碰 Core 的主 session，也不改 Persona：每条线程自己带上下文、自己调模型，
 * 干完活再把结果作为一条事件交回主 session，由桌宠用自己的口吻说出来。
 *
 * 线程有两档：
 *   · think —— 只调模型，只写文字（默认）。
 *   · work  —— 带一套限定在 cwd 里的工具：读、写、改、列目录、搜索、跑 PowerShell。
 *              工具由 WorkspaceTools 执行，敏感文件与越界路径一律拒绝；面板能看见、能降级。
 *
 * 为什么这样设计：Cortico 的 Core 只有一个接收事件的常驻 session，
 * 想在不改框架的前提下并行处理多件事，唯一干净的位置就是 World——
 * World 本来就可以推事件、给工具、带面板，也可以自己调模型。
 *
 * 池子的规则见 pool.ts：空闲保底 1 条，所以「两条在忙」时池子里是三条（2 忙 + 1 闲），
 * 第三件事进来会开第四条；到上限才排队（或按配置临时借用保底那条）。
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { Language } from 'cortico/core/language.ts';
import { THREADS_CONFIG_GROUP, readThreadsConfig, type ThreadsConfigSection } from './config.ts';
import { ThreadPool } from './pool.ts';
import {
  Thread, titleOf, ThreadError, type FailureKind, type ThreadProfile, type ThreadProgress, type ToolRunResult,
} from './thread.ts';
import {
  complete, completeTurn, endpointLabel, resolveEndpoint, type AgentMessage, type ModelMessage, type ModelUsage,
  type ToolSpec, type TurnResult,
} from './model.ts';
import { WorkspaceTools, type WorkToolSpec } from './workspace.ts';
import { chargeFor } from './pricing.ts';
import { composeResumeTask } from './resume.ts';

export const THREADS_REPORT = 'threads.report';
export const THREADS_ERROR = 'threads.error';

const ENV_PROMPT_FILE = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
/** 单条任务文本的上限，防止把整份文件塞进来。 */
const TASK_MAX = 12_000;
/** 交给主 session 的回报正文上限。 */
const REPORT_MAX = 6_000;
/** 写进线程指令的人格文件上限：只借一点语气，不复制整个工作区。 */
const PERSONA_MAX = 2_600;
/** work 档单次读文件 / 输出上限（workspace.ts 的默认值也在这里定一次）。 */
const MAX_READ_BYTES = 256 * 1024;
const MAX_TOOL_OUTPUT = 24_000;

const KIND_LABEL: Record<FailureKind, string> = {
  empty: '模型返回空',
  timeout: '超时',
  canceled: '被取消',
  http: '模型接口报错',
  network: '网络错误',
  parse: '返回格式不认识',
  model: '模型出错',
  tool: '工具报错',
  steps: '步骤超限',
  unknown: '原因不明',
};

interface QueuedTask {
  text: string;
  title: string;
  profile: ThreadProfile;
  cwd: string;
  /** 这次任务手动指定的步数上限；省略时用设置里的默认值。 */
  maxSteps?: number;
}

interface StoredThread {
  id: string;
  title: string;
  history: ModelMessage[];
  lastReply: string;
}

interface StoredState {
  version: 1;
  seq: number;
  threads: StoredThread[];
}

const nowIso = (date = new Date()): string => {
  const pad = (n: number) => String(n).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
};

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n（后略）` : text);

const readText = (file: string): string => {
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  } catch {
    return '';
  }
};

/** 交给模型的工具声明；describe.json 和运行时共用这一份。 */
export const THREADS_TOOL_SPECS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  {
    name: 'thread_ask',
    description:
      '把一件可以独立完成的事交给一条后台线程，立刻返回，你自己继续陪着对方。'
      + '对方交代的活要花一会儿（写东西、整理、比较、算、想），或者你手上已经有一件事在跑时用它。'
      + '不要用它来做：一句就能答完的闲聊；需要你亲自看屏幕、动手操作电脑的事（那些用你自己的工具）。'
      + 'profile 选档：think（默认）只思考、只写文字；work 能在 cwd 里读文件、写文件、改文件、列目录、按内容搜索、跑 PowerShell。'
      + '要读一个现成文件、跑命令看结果、整理目录，就用 work 并给 cwd；只是写字、想方案、比较，用 think。'
      + 'cwd 是 work 档的根目录，省略则用你的工作区；线程绝对不许越出它，也读不到 .env、密钥、凭据，碰不到键鼠和发消息通道。'
      + 'max_steps 可选：这次任务最多几步工具调用，省略用设置里的上限（默认 24）；快用完时它会先交一版中间结果再失败。'
      + 'resume_from 可选：接续某条没做完的线程（如 t2），会带上它的原任务、已读/已改文件与中间结果。'
      + 'text 写清楚要做什么、交付什么；title 是给人看的一行小标题，可省。'
      + '线程完成后会有一条回报，你用自己的口吻把结果告诉对方，别提前替它编答案。',
    tags: ['flow', 'write'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: '交给线程的任务，写清目标与交付物。' },
        title: { type: 'string', description: '一行小标题，给人看；省略时取任务开头。' },
        profile: {
          type: 'string',
          enum: ['think', 'work'],
          description: 'think（默认）只思考；work 可用文件与命令工具。',
        },
        cwd: {
          type: 'string',
          description: '仅 work 档：工作目录，绝对路径或相对部署目录。省略则用你的工作区。',
        },
        max_steps: {
          type: 'integer',
          minimum: 1,
          maximum: 64,
          description: '可选：这次任务最多几步工具调用。省略用设置里的上限（默认 24）；快用完时会自动放宽一次，仍不够就交中间结果。',
        },
        resume_from: {
          type: 'string',
          description: '可选：接续哪条线程（如 t2）没做完的活。会带上它的原任务、已读/已改文件和中间结果，并默认沿用它的档位与目录。',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'thread_tell',
    description:
      '给一条已经在跑的线程补一句话：对方改了要求、补了条件，或者只是顺便接一句。'
      + '线程会在手头这一轮答完后处理它，不会打断正在进行的模型调用。'
      + '只能转话，不能借它给线程临时加工具权限；要换档或换目录，等这条线程空下来后重新派活。'
      + '如果对方只是在跟你闲聊，不用转给线程——你自己答就好。',
    tags: ['write'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        thread_id: { type: 'string', description: '线程 id，如 t2。' },
        text: { type: 'string', description: '要补给它的话。' },
      },
      required: ['thread_id', 'text'],
    },
  },
  {
    name: 'thread_list',
    description:
      '看一眼线程池：哪几条在忙、哪几条空闲、各自什么档位（think/work）、work 线程在哪个目录、跑到了第几步、最近调用了什么工具、排队的还有几件。派活前不确定时先看这个。',
    tags: ['read', 'snapshot'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'thread_stop',
    description: '停掉一条线程并作废它：它手头的活不会再有回报。只在对方明确不要了、或线程卡死时用。',
    tags: ['write'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        thread_id: { type: 'string', description: '要停的线程 id，如 t2。' },
      },
      required: ['thread_id'],
    },
  },
];

export const THREADS_EVENTS = [
  {
    type: THREADS_REPORT,
    description: {
      zh: '某条后台线程干完了一件活：带标题与结果，让桌宠用自己的口吻转告对方。',
      en: 'A background thread finished a task: the title and the result, so the pet can tell the person in its own voice.',
    },
    trigger: 'flush' as const,
  },
  {
    type: THREADS_ERROR,
    description: {
      zh: '某条后台线程这次调用失败了：带标题、失败类别（模型返回空/超时/工具报错/被取消/步骤超限）与原因，让桌宠决定怎么说明。',
      en: 'A background thread failed this call: the title, the failure kind (empty, timeout, tool error, canceled, too many steps) and the reason, for the pet to explain.',
    },
    trigger: 'flush' as const,
  },
];

export interface ThreadsWorldOptions {
  /** worlds.threads 的活引用。 */
  cfg: ThreadsConfigSection;
  botDir: string;
  dataDir: string;
  botName: string;
}

export class ThreadsWorld implements World {
  readonly id = 'threads';
  private readonly rawCfg: ThreadsConfigSection;
  private readonly botDir: string;
  private readonly dataDir: string;
  private readonly botName: string;
  private readonly pool = new ThreadPool<QueuedTask>({ maxThreads: 4, reserveIdle: 1, onFull: 'queue' });
  private readonly threads = new Map<string, Thread>();
  /** 每条 work 线程一个执行器，按 cwd 缓存；线程换目录时重建。 */
  private readonly workspaces = new Map<string, { cwd: string; tools: WorkspaceTools }>();
  /** 最近一次任务的进度；线程停掉后仍保留，供「接着做」用。 */
  private readonly progressCache = new Map<string, ThreadProgress>();
  private readonly stateFile: string;
  private seq = 0;
  private host: WorldHost | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  /** 读档与补保底是否已完成。start() 本身只做赋值，避免任何同步 I/O 卡住挂载。 */
  private ready = false;
  private initError: string | null = null;
  /** 每次 start/stop 递增；延迟初始化用它作废旧代次。 */
  private generation = 0;

  constructor(opts: ThreadsWorldOptions) {
    this.rawCfg = opts.cfg;
    this.botDir = opts.botDir;
    this.dataDir = opts.dataDir;
    this.botName = opts.botName || '桌宠';
    this.stateFile = join(opts.dataDir, 'threads', 'state.json');
  }

  private get config(): ThreadsConfigSection {
    return readThreadsConfig(this.rawCfg);
  }

  // ── World 契约 ──────────────────────────────────────────────────────────

  envPromptVars(): Record<string, string> {
    // 前缀构建期间抛错会让 Core 卸载整个 World；这里任何情况都只返回文字。
    try {
      return { 'threads.status': this.statusLine() };
    } catch (error) {
      this.host?.log.warn('多线程：读取状态失败', { error: error instanceof Error ? error.message : String(error) });
      return { 'threads.status': '线程池状态暂不可用。' };
    }
  }

  tools(): ToolDef[] {
    const [ask, tell, list, stop] = THREADS_TOOL_SPECS;
    // 单个工具失败只回失败回执，不把异常抛回主循环。
    const guard = (name: string, fn: (args: Record<string, unknown>) => string): ToolDef['handler'] =>
      async (args) => {
        try {
          return fn(args);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          this.host?.log.error(`多线程：工具 ${name} 出错`, { error: detail });
          return { text: `${name} 出错：${detail}`, failed: true };
        }
      };
    return [
      { ...ask, handler: guard('thread_ask', (args) => this.toolAsk(args)) },
      { ...tell, handler: guard('thread_tell', (args) => this.toolTell(args)) },
      { ...list, handler: guard('thread_list', () => this.toolList()) },
      { ...stop, handler: guard('thread_stop', (args) => this.toolStop(args)) },
    ];
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const zh = language === 'zh' || language === 'zh-Hant';
    return {
      label: zh ? '多线程' : 'Threads',
      lamps: [{ label: zh ? '线程池' : 'Thread pool', state: 'online', hint: this.statusLine() }],
      badges: [
        { label: zh ? '忙' : 'busy', value: this.pool.counts.running },
        { label: zh ? '闲' : 'idle', value: this.pool.counts.idle },
      ],
      config: [THREADS_CONFIG_GROUP],
      panels: [
        {
          id: 'live',
          title: zh ? '多线程 · 线程池' : 'Threads · live',
          description: zh
            ? '每一条线程在忙什么、什么档位、在哪个目录、跑了几步、刚用了什么工具、最近一句说了什么；可以把 work 线程降级或停掉。'
            : 'What each lane is doing, its profile, working directory, steps, latest tools and line; downgrade a work lane or stop it.',
          getMethods: ['snapshot'],
        },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'live') throw new Error(zh ? `未知面板：${panel}` : `Unknown panel: ${panel}`);
        if (method === 'snapshot') return this.snapshot();
        if (method === 'stop') return this.panelStop(String(args?.[0] ?? ''));
        if (method === 'downgrade') return this.panelDowngrade(String(args?.[0] ?? ''));
        throw new Error(zh ? `未知方法：${method}` : `Unknown method: ${method}`);
      },
      promptDocs: [
        {
          key: 'worlds.threads.envPrompt',
          title: zh ? '多线程 · 环境提示词' : 'Threads · environment prompt',
          description: zh
            ? '告诉她线程池怎么用：什么时候派活、think/work 怎么选、回报来了怎么转告。'
            : 'How to use the pool: when to delegate, think versus work, how to relay a report.',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            {
              name: 'threads.status',
              description: zh
                ? '此刻的线程池状态：几条在忙、几条空闲、排了几件、上限多少、work 档开没开。'
                : 'The pool right now: busy, idle, queued, the cap, and whether work is allowed.',
            },
          ],
        },
      ],
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    const generation = ++this.generation;
    this.ready = false;
    this.initError = null;
    this.pool.clear();
    this.threads.clear();
    this.workspaces.clear();
    this.progressCache.clear();
    this.seq = 0;
    try {
      host.log.info('多线程：World 启动', { state: this.stateFile, work: this.config.allowWork });
    } catch {
      /* 日志失败不影响启动 */
    }
    // start() 立即返回：读档与补保底放到微任务，避免同步 I/O 或补线程卡住挂载。
    queueMicrotask(() => {
      if (generation !== this.generation || this.host !== host) return;
      this.initialize(generation);
    });
  }

  private initialize(generation: number): void {
    try {
      this.load();
      if (generation !== this.generation) return;
      this.syncPool();
      this.ensureReserve();
      this.ready = true;
      const counts = this.pool.counts;
      this.host?.log.info('多线程：线程池已就绪', {
        threads: counts.size, idle: counts.idle, max: counts.max, state: this.stateFile,
        work: this.config.allowWork ? '可用' : '已关闭',
      });
    } catch (error) {
      this.initError = error instanceof Error ? error.message : String(error);
      this.ready = false;
      this.host?.log.error('多线程：初始化失败', { err: error });
    }
  }

  async stop(): Promise<void> {
    this.generation++;
    this.ready = false;
    const host = this.host;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    // 先留档再作废：停掉 World 不该把线程历史一起清掉，下次挂载还要接得上。
    try {
      this.saveNow();
    } catch (error) {
      host?.log.warn('多线程：停止时存档失败', { error: error instanceof Error ? error.message : String(error) });
    }
    for (const thread of this.threads.values()) {
      try {
        thread.dispose();
      } catch (error) {
        host?.log.warn('多线程：停止线程失败', { thread: thread.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    this.threads.clear();
    this.workspaces.clear();
    this.progressCache.clear();
    this.pool.clear();
    try {
      host?.log.info('多线程：World 停止');
    } catch {
      /* ignore */
    }
    this.host = null;
  }

  // ── 工具实现 ────────────────────────────────────────────────────────────

  private toolAsk(args: Record<string, unknown>): string {
    if (!this.host) return '线程池还没启动（World 未挂载）。';
    if (!this.ready) {
      return this.initError
        ? `线程池初始化失败：${this.initError}。可以看 core.log 里「多线程：初始化失败」那行。`
        : '线程池正在启动，请过一两秒再试。';
    }
    const baseText = typeof args.text === 'string' ? args.text.trim() : '';
    if (!baseText) return 'thread_ask 需要 text：要做什么。';
    if (baseText.length > TASK_MAX) return `任务太长了（${baseText.length} 字符），请压缩到 ${TASK_MAX} 以内，或先写进文件再让线程读。`;
    const resumeFrom = typeof args.resume_from === 'string' ? args.resume_from.trim() : '';
    const resume = resumeFrom ? this.progressOf(resumeFrom) : null;
    if (resumeFrom && !resume) return `没有 ${resumeFrom} 的进度记录，接不上。可以用 thread_list 看现有线程。`;
    const explicitProfile: ThreadProfile | null = args.profile === 'work' || args.profile === 'think' ? args.profile : null;
    let profile: ThreadProfile = explicitProfile ?? (resume?.profile === 'work' ? 'work' : 'think');
    let cwd = '';
    let downgraded = '';
    const cfg = this.config;
    if (profile === 'work') {
      if (!cfg.allowWork) {
        profile = 'think';
        downgraded = '（work 档已在设置里关闭，这次降为只思考）';
      } else {
        const cwdArg = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : (resume?.cwd || undefined);
        const dir = this.resolveWorkDir(cwdArg);
        if (!dir.ok) return dir.error;
        cwd = dir.dir;
      }
    }
    let text = baseText;
    let resumeNote = '';
    if (resume) {
      // 「# 这次要做的」必须完整保留；原任务与进度按剩余预算缩短。
      text = composeResumeTask({
        resumeFrom,
        resume,
        baseText,
        progressLines: this.progressLines(resume),
        maxLength: TASK_MAX,
      });
      resumeNote = `，接续 ${resumeFrom} 的进度`;
    }
    const title = typeof args.title === 'string' && args.title.trim()
      ? titleOf(args.title, 40)
      : resume
        ? titleOf(`${resume.title || baseText}（续）`)
        : titleOf(baseText);
    this.syncPool(cfg);
    const plan = this.pool.plan();
    const requestedSteps = Number(args.max_steps);
    const maxSteps = Number.isFinite(requestedSteps) && requestedSteps > 0
      ? Math.min(64, Math.max(1, Math.floor(requestedSteps)))
      : undefined;
    const task: QueuedTask = { text, title, profile, cwd, ...(maxSteps ? { maxSteps } : {}) };
    if (plan.kind === 'queue') {
      const position = this.pool.enqueue(task);
      this.saveSoon();
      return `池子满了（${this.pool.counts.running} 忙 / ${this.pool.counts.idle} 闲 / 上限 ${cfg.maxThreads}），已排队：第 ${position} 位，标题「${title}」${resumeNote}${downgraded}。空出来就会自动开工，不用再问。`;
    }
    const thread = plan.kind === 'reuse' ? this.threads.get(plan.threadId) : this.spawnThread();
    if (!thread) return '找不到空闲线程，请稍后再试。';
    this.pool.assign(thread.id);
    thread.start(text, title, { profile, cwd, maxSteps });
    this.ensureReserve();
    this.saveSoon();
    this.host.log.debug('多线程：派活', {
      thread: thread.id, title, plan: plan.kind, profile, cwd: cwd || undefined, maxSteps, resumeFrom: resumeFrom || undefined,
    });
    const mode = profile === 'work' ? `work 档，工作目录 ${cwd}` : 'think 档';
    const stepsNote = maxSteps ? `，步数上限 ${maxSteps}` : `，步数上限 ${cfg.maxSteps}`;
    return `已交给 ${thread.id}（${plan.kind === 'reuse' ? '复用了空闲线程' : '新开了一条线程'}），${mode}${stepsNote}，标题「${title}」${resumeNote}${downgraded}。池子：${this.pool.counts.running} 忙 / ${this.pool.counts.idle} 闲 / 上限 ${cfg.maxThreads}，排队 ${this.pool.counts.queued}。完成后会有回报。`;
  }

  private toolTell(args: Record<string, unknown>): string {
    const id = typeof args.thread_id === 'string' ? args.thread_id.trim() : '';
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!id) return 'thread_tell 需要 thread_id。';
    if (!text) return 'thread_tell 需要 text。';
    const thread = this.threads.get(id);
    if (!thread) {
      const known = [...this.threads.keys()].join('、') || '（还没有线程）';
      return `没有 ${id} 这条线程。现在有：${known}。`;
    }
    if (thread.isDisposed) return `${id} 已经停掉了，不能再转话。`;
    const wasIdle = thread.state === 'idle';
    if (wasIdle) this.pool.assign(id);
    thread.tell(text);
    if (wasIdle) this.ensureReserve();
    this.saveSoon();
    return thread.pending > 0
      ? `已转给 ${id}；它手头这一轮答完就接着看这句。`
      : `已转给 ${id}。`;
  }

  private toolList(): string {
    if (!this.ready) {
      return this.initError ? `线程池初始化失败：${this.initError}` : '线程池正在启动，请过一两秒再试。';
    }
    const counts = this.pool.counts;
    const work = this.config.allowWork ? 'work 可用' : 'work 已关闭';
    const head = `线程池 ${counts.size}/${counts.max}（保底 ${counts.reserve} 空闲）：${counts.running} 忙 / ${counts.idle} 闲 / ${counts.queued} 排队。${work}。`;
    const lines = [...this.threads.values()].map((thread) => {
      const state = thread.state === 'running'
        ? `忙 ${Math.max(1, Math.round((Date.now() - (thread.startedAt ?? Date.now())) / 1000))}s`
        : '闲';
      const scope = thread.profile === 'work'
        ? `work → ${clip(thread.cwd || '（未指定）', 60)}`
        : 'think';
      const last = thread.lastReply ? ` · 最近：${clip(thread.lastReply.replace(/\s+/g, ' '), 60)}` : '';
      const failure = thread.failureKind ? ` · 上次失败：${KIND_LABEL[thread.failureKind]}` : '';
      const tools = thread.steps > 0
        ? ` · 步骤 ${thread.steps}${thread.stepLimit ? `/${thread.stepLimit}` : ''}，工具 ${thread.toolCalls} 次`
        : '';
      const readCount = thread.readFiles.length;
      const changedCount = new Set(thread.changedFiles.map((file) => file.path)).size;
      const touched = readCount || changedCount
        ? ` · 读 ${readCount} / 改 ${changedCount} 个文件`
        : '';
      const recent = thread.recentTools.length
        ? ` · 刚用 ${thread.recentTools.slice(-2).map((t) => `${t.name}${t.ok ? '✓' : '✗'}`).join(' ')}`
        : '';
      return `${thread.id} [${state}] [${scope}] ${thread.title || '（还没接过活）'}${tools}${touched}${recent} · 已回 ${thread.replies} 条${failure}${last}`;
    });
    const queued = this.pool.peekQueue(5).map((task, index) => `排队 ${index + 1}. ${task.title}（${task.profile === 'work' ? 'work' : 'think'}）`);
    return [head, ...lines, ...queued].join('\n') || head;
  }

  private toolStop(args: Record<string, unknown>): string {
    const id = typeof args.thread_id === 'string' ? args.thread_id.trim() : '';
    const thread = this.threads.get(id);
    if (!thread) return `没有 ${id} 这条线程。`;
    // 停掉也要留一份进度：最常见的就是「停掉省钱、过一会儿再接上」。
    this.progressCache.set(id, thread.progress());
    thread.dispose();
    this.threads.delete(id);
    this.workspaces.delete(id);
    this.pool.remove(id);
    this.dispatchQueue();
    this.ensureReserve();
    this.saveSoon();
    return `已停掉 ${id}。池子：${this.pool.counts.running} 忙 / ${this.pool.counts.idle} 闲 / 上限 ${this.pool.counts.max}。`;
  }

  // ── 线程生命周期 ────────────────────────────────────────────────────────

  private spawnThread(): Thread {
    const id = `t${++this.seq}`;
    const thread = this.threadFor(id);
    this.host?.log.debug('多线程：开线程', { thread: id });
    return thread;
  }

  private threadFor(id: string): Thread {
    const thread = new Thread(id, {
      complete: (messages, signal, threadId) => this.callModel(messages, signal, threadId),
      turn: (messages, tools, signal, threadId) => this.callTurn(messages, tools, signal, threadId),
      callTool: (name, args, signal, threadId) => this.callTool(name, args, signal, threadId),
      toolSpecs: (threadId) => this.toolSpecsFor(threadId),
      maxSteps: () => this.config.maxSteps,
      onReply: (self, reply, input) => this.onReply(self, reply, input),
      onError: (self, error, input) => this.onError(self, error, input),
      onIdle: (self) => this.onIdle(self),
      historyTurns: () => this.config.historyTurns,
    });
    this.threads.set(id, thread);
    this.pool.add(id, 'idle');
    return thread;
  }

  /** 线程此刻的工具表：只有 work 档且全局开关打开时才有。 */
  private toolSpecsFor(threadId: string): ToolSpec[] {
    const thread = this.threads.get(threadId);
    if (!thread || thread.profile !== 'work') return [];
    if (!this.config.allowWork) return [];
    const workspace = this.workspaceFor(thread);
    return workspace ? (workspace.specs() as WorkToolSpec[]) : [];
  }

  /** 按 thread.cwd 惰性创建执行器；目录没了就返回 null（线程只能答文字）。 */
  private workspaceFor(thread: Thread): WorkspaceTools | null {
    if (!thread.cwd) return null;
    const cached = this.workspaces.get(thread.id);
    if (cached && cached.cwd === thread.cwd) return cached.tools;
    try {
      const tools = new WorkspaceTools({
        cwd: thread.cwd,
        protectedPaths: this.protectedPaths(),
        maxReadBytes: MAX_READ_BYTES,
        maxOutputChars: MAX_TOOL_OUTPUT,
        commandTimeoutSec: this.config.commandTimeoutSec,
      });
      this.workspaces.set(thread.id, { cwd: thread.cwd, tools });
      return tools;
    } catch (error) {
      this.host?.log.warn('多线程：工作目录不可用', {
        thread: thread.id, cwd: thread.cwd, error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** 线程一律不许读写的部署目录。 */
  private protectedPaths(): string[] {
    return [
      join(this.botDir, '.env'),
      join(this.botDir, '..', 'providers'),
      join(this.dataDir, 'threads'),
    ];
  }

  private resolveWorkDir(input: unknown): { ok: true; dir: string } | { ok: false; error: string } {
    const raw = typeof input === 'string' ? input.trim() : '';
    const fallback = join(this.botDir, 'workspace');
    const base = existsSync(fallback) ? fallback : this.botDir;
    const target = raw ? (isAbsolute(raw) ? raw : resolve(this.botDir, raw)) : base;
    if (!existsSync(target)) return { ok: false, error: `工作目录不存在：${target}` };
    let real: string;
    try {
      real = realpathSync.native(target);
    } catch {
      real = target;
    }
    try {
      if (!statSync(real).isDirectory()) return { ok: false, error: `工作目录不是文件夹：${real}` };
    } catch {
      return { ok: false, error: `工作目录读不了：${real}` };
    }
    return { ok: true, dir: real };
  }

  private syncPool(cfg = this.config): void {
    this.pool.setOptions({ maxThreads: cfg.maxThreads, reserveIdle: cfg.reserveIdle, onFull: cfg.onFull });
  }

  /** 把空闲保底补齐；受上限限制，补不出来就算了。任何一条开不出来都只记日志，不让调用方炸。 */
  private ensureReserve(): void {
    try {
      this.syncPool();
    } catch (error) {
      this.host?.log.error('多线程：读取配置失败，补保底跳过', { err: error });
      return;
    }
    for (let i = 0; i < 9 && this.pool.deficit() > 0; i++) {
      try {
        this.spawnThread();
      } catch (error) {
        this.host?.log.error('多线程：补保底线程失败', { err: error });
        return;
      }
    }
  }

  private onIdle(thread: Thread): void {
    try {
      this.pool.release(thread.id);
    } catch (error) {
      this.host?.log.warn('多线程：线程回收失败', { thread: thread.id, err: error });
    }
    try {
      this.dispatchQueue();
    } catch (error) {
      this.host?.log.error('多线程：派发排队任务失败', { err: error });
    }
    try {
      this.ensureReserve();
    } catch (error) {
      this.host?.log.error('多线程：补保底失败', { err: error });
    }
    this.saveSoon();
  }

  private dispatchQueue(): void {
    let guard = 0;
    while (this.pool.queued > 0 && guard++ < 9) {
      this.syncPool();
      const plan = this.pool.plan();
      if (plan.kind === 'queue') return;
      const task = this.pool.dequeue();
      if (!task) return;
      try {
        const thread = plan.kind === 'reuse' ? this.threads.get(plan.threadId) : this.spawnThread();
        if (!thread) {
          this.pool.enqueue(task);
          return;
        }
        this.pool.assign(thread.id);
        thread.start(task.text, task.title, { profile: task.profile, cwd: task.cwd, maxSteps: task.maxSteps });
        this.host?.log.debug('多线程：排队任务开工', { thread: thread.id, title: task.title, profile: task.profile, maxSteps: task.maxSteps });
      } catch (error) {
        this.pool.enqueue(task);
        this.host?.log.error('多线程：排队任务开工失败', { err: error });
        return;
      }
      this.ensureReserve();
    }
  }

  // ── 模型调用与工具执行 ──────────────────────────────────────────────────

  private async callModel(messages: readonly ModelMessage[], signal: AbortSignal, threadId: string): Promise<string> {
    const cfg = this.config;
    const resolved = resolveEndpoint(this.botDir, { endpoint: cfg.endpoint, model: cfg.model, apiKeyEnv: cfg.apiKeyEnv });
    if (!resolved.endpoint) throw new ThreadError('model', resolved.error ?? '模型端点不可用');
    const result = await complete(resolved.endpoint, {
      instructions: this.instructions(threadId),
      messages,
      maxTokens: cfg.maxTokens,
      temperature: cfg.temperature,
      timeoutMs: cfg.timeoutSec * 1000,
      signal,
    });
    this.reportUsage(result.usage, resolved.endpoint.model, threadId);
    return result.text;
  }

  private async callTurn(messages: readonly AgentMessage[], tools: readonly ToolSpec[], signal: AbortSignal, threadId: string): Promise<TurnResult> {
    const cfg = this.config;
    const resolved = resolveEndpoint(this.botDir, { endpoint: cfg.endpoint, model: cfg.model, apiKeyEnv: cfg.apiKeyEnv });
    if (!resolved.endpoint) throw new ThreadError('model', resolved.error ?? '模型端点不可用');
    const result = await completeTurn(resolved.endpoint, {
      instructions: this.instructions(threadId),
      messages,
      tools,
      maxTokens: cfg.maxTokens,
      temperature: cfg.temperature,
      timeoutMs: cfg.timeoutSec * 1000,
      signal,
    });
    this.reportUsage(result.usage, resolved.endpoint.model, threadId);
    return result;
  }

  private async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal, threadId: string): Promise<ToolRunResult> {
    const thread = this.threads.get(threadId);
    if (!thread || thread.profile !== 'work') return { text: '这条线程没有工具权限。', ok: false };
    if (!this.config.allowWork) return { text: 'work 档已在设置里关闭，工具不能执行。', ok: false };
    const workspace = this.workspaceFor(thread);
    if (!workspace) return { text: '工作目录不可用，工具不能执行。', ok: false };
    return workspace.call(name, args, signal);
  }

  private reportUsage(usage: ModelUsage | undefined, model: string, threadId: string): void {
    if (!usage || !this.host?.reportUsage) return;
    try {
      // 带上价格快照，用量页才不会把「线程」这一组算成「未知」。模型不在价格表里就不报价。
      const charge = chargeFor(model, usage);
      this.host.reportUsage(usage, {
        model,
        label: `线程 ${threadId}`,
        ...(charge ? { charges: [charge] } : {}),
      } as Parameters<WorldHost['reportUsage']>[1]);
    } catch {
      /* 记账失败不影响这次回复 */
    }
  }

  /** 「这次改了哪些文件」的一行说明；没有改动返回空串。 */
  private changedLine(thread: Thread): string {
    if (thread.changedFiles.length === 0) return '';
    const actions = new Map<string, 'write' | 'edit'>();
    for (const file of thread.changedFiles) actions.set(file.path, file.action);
    const parts = [...actions].map(([path, action]) => `${path}（${action === 'write' ? '写入' : '修改'}）`);
    return `已改文件：${parts.slice(0, 12).join('、')}${parts.length > 12 ? ` 等 ${parts.length} 个` : ''}`;
  }

  /** 取一条线程刚做完（或做失败）的进度；线程停掉后仍能从缓存里拿到。 */
  private progressOf(id: string): ThreadProgress | null {
    const thread = this.threads.get(id);
    return thread ? thread.progress() : (this.progressCache.get(id) ?? null);
  }

  /** 进度记录的文本形式：给失败回报和 resume 共用。 */
  private progressLines(progress: ThreadProgress): string[] {
    const lines = [
      `进度：已用 ${progress.steps} 步 / ${progress.toolCalls} 次工具调用${progress.stepExtensions ? `（步数自动放宽过 ${progress.stepExtensions} 次）` : ''}`,
    ];
    if (progress.read.length) {
      lines.push(`已读文件：${progress.read.slice(0, 12).join('、')}${progress.read.length > 12 ? ` 等 ${progress.read.length} 个` : ''}`);
    }
    if (progress.changed.length) {
      const parts = progress.changed.slice(0, 12).map((file) => `${file.path}（${file.action === 'write' ? '写入' : '修改'}）`);
      lines.push(`已改文件：${parts.join('、')}${progress.changed.length > 12 ? ` 等 ${progress.changed.length} 个` : ''}`);
    }
    if (progress.recentTools.length) {
      lines.push(`最近工具：${progress.recentTools.map((tool) => `${tool.name}${tool.ok ? '✓' : '✗'}`).join('、')}`);
    }
    if (progress.partial) lines.push(`中间结果：${clip(progress.partial, 1500)}`);
    return lines;
  }

  private async onReply(thread: Thread, reply: string, input: string): Promise<void> {
    this.saveSoon();
    this.progressCache.set(thread.id, thread.progress(reply));
    this.host?.log.info('多线程：线程完成', {
      thread: thread.id, title: thread.title, profile: thread.profile, steps: thread.steps, tools: thread.toolCalls,
      changed: thread.changedFiles.length, chars: reply.length,
    });
    const changed = this.changedLine(thread);
    const text = `[后台线程 ${thread.id} 完成] ${thread.title}\n${clip(reply, REPORT_MAX)}${changed ? `\n${changed}` : ''}`;
    await this.push(THREADS_REPORT, text, {
      thread: thread.id,
      title: thread.title,
      profile: thread.profile,
      steps: thread.steps,
      toolCalls: thread.toolCalls,
      ...(changed ? { changed: thread.changedFiles.map((file) => ({ path: file.path, action: file.action })) } : {}),
      ...(thread.stepExtensions ? { stepExtensions: thread.stepExtensions } : {}),
      input: clip(input, 500),
      reply: clip(reply, REPORT_MAX),
    });
  }

  private async onError(thread: Thread, error: ThreadError, input: string): Promise<void> {
    this.saveSoon();
    const kind = thread.failureKind ?? error.kind ?? 'unknown';
    const partial = typeof error.partial === 'string' ? error.partial.trim() : '';
    const progress = thread.progress(partial);
    this.progressCache.set(thread.id, progress);
    this.host?.log.warn('多线程：线程失败', {
      thread: thread.id, title: thread.title, profile: thread.profile, kind,
      steps: thread.steps, tools: thread.toolCalls, read: thread.readFiles.length,
      changed: thread.changedFiles.length, error: error.message,
    });
    const lines = [
      `[后台线程 ${thread.id} 失败] ${thread.title}`,
      `类别：${KIND_LABEL[kind] ?? kind}`,
      `原因：${clip(error.message, 500)}`,
      ...this.progressLines(progress),
    ];
    await this.push(THREADS_ERROR, lines.join('\n'), {
      thread: thread.id,
      title: thread.title,
      profile: thread.profile,
      kind,
      steps: thread.steps,
      toolCalls: thread.toolCalls,
      ...(thread.changedFiles.length ? { changed: thread.changedFiles.map((file) => ({ path: file.path, action: file.action })) } : {}),
      ...(thread.stepExtensions ? { stepExtensions: thread.stepExtensions } : {}),
      ...(partial ? { partial: clip(partial, 1500) } : {}),
      progress: {
        ...progress,
        read: progress.read.slice(0, 20),
        changed: progress.changed.slice(0, 20),
        lastReply: clip(progress.lastReply, 1000),
        partial: clip(progress.partial, 1500),
      },
      input: clip(input, 500),
      error: clip(error.message, 500),
    });
  }

  private async push(type: string, text: string, meta: Record<string, unknown>): Promise<void> {
    const host = this.host;
    if (!host) return;
    try {
      await host.pushEvent({
        type,
        source: this.id,
        senderKey: 'threads',
        ts: nowIso(),
        text,
        meta,
      }, { trigger: 'flush' });
    } catch (error) {
      host.log.warn('多线程：回报事件没推出去', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  // ── 给模型的指令 ────────────────────────────────────────────────────────

  /**
   * 线程的 system 文本。只借人格文件的三千字以内的开头，目的是语气一致，
   * 不把整份记忆搬进每条线程——那会很贵，也会让线程以为自己知道得比实际多。
   * work 档额外写明工作目录与工具边界。
   */
  private instructions(threadId: string): string {
    const thread = this.threads.get(threadId);
    const profile = thread?.profile ?? 'think';
    const cwd = thread?.cwd ?? '';
    const readPersona = (name: string): string => {
      for (const dir of ['workspace', 'memory']) {
        const text = readText(join(this.botDir, dir, name)).trim();
        if (text) return text;
      }
      return '';
    };
    const constitution = readPersona('CONSTITUTION.md');
    const partner = readPersona('PARTNER.md');
    const lines = [
      `你是「${this.botName}」的一条后台线程。对方正在和「${this.botName}」聊天；你负责其中一件可以独立完成的事，和其他线程并行工作。`,
      '用第一人称说话，就像 TA 本人；不要提「线程」「编号」「后台」「池子」「模型」这些词。',
      '回答短、直接、能原样说出口；除非对方明确要细节，控制在几句话内。不要用 Markdown 标题或列表，不要写「作为 AI」。',
      '对方用哪种语言，你就用哪种语言；对方没要求时不要主动加戏、不要反问要不要继续。',
      '你只看见这一个任务和少量人格摘录，看不到聊天全文；不确定的事就说不知道，不要编。',
    ];
    if (profile === 'work' && this.config.allowWork) {
      lines.push(
        `\n# 你手上的工具（work 档）\n`
        + `你的工作目录是：${cwd}。所有相对路径都以它为准，绝对不许越出它；越界的调用会被拒绝。\n`
        + '可用：read_file（读文本，按行）、write_file（整体写）、edit_file（局部替换）、list_dir（看结构）、search_files（按内容搜索）、run_powershell（跑命令，默认在同一个目录）。\n'
        + '先看再改：改文件前先 read_file 确认原文，改完再用 read_file 或 run_powershell 核对。\n'
        + '读不到 .env、密钥、凭据文件，也读不到受保护的部署目录；不要尝试绕过。\n'
        + '工具跑完、结果确认过，再给最终答复；答复里说结果和关键发现，不要逐条罗列你调了什么工具。',
      );
    }
    if (constitution) lines.push(`\n# 关于你自己（摘录）\n${clip(constitution, PERSONA_MAX)}`);
    if (partner) lines.push(`\n# 关于对方（摘录）\n${clip(partner, PERSONA_MAX)}`);
    return lines.join('\n');
  }

  // ── 面板 ────────────────────────────────────────────────────────────────

  private statusLine(): string {
    if (this.initError) return `线程池初始化失败：${clip(this.initError, 120)}`;
    if (!this.ready) return '线程池正在启动…';
    const counts = this.pool.counts;
    const work = this.config.allowWork ? 'work 可用' : 'work 已关闭';
    return `线程池 ${counts.size}/${counts.max}：${counts.running} 条在忙，${counts.idle} 条空闲（保底 ${counts.reserve}），${counts.queued} 件排队；${work}。`;
  }

  snapshot(): Record<string, unknown> {
    const counts = this.pool.counts;
    const cfg = this.config;
    const defaultCwd = join(this.botDir, 'workspace');
    return {
      at: nowIso(),
      botName: this.botName,
      ready: this.ready,
      ...(this.initError ? { initError: this.initError } : {}),
      pool: { ...counts, onFull: cfg.onFull },
      work: {
        allowed: cfg.allowWork,
        maxSteps: cfg.maxSteps,
        commandTimeoutSec: cfg.commandTimeoutSec,
        defaultCwd: existsSync(defaultCwd) ? defaultCwd : this.botDir,
      },
      threads: [...this.threads.values()].map((thread) => thread.snapshot()),
      queue: this.pool.peekQueue(20).map((task, index) => ({
        position: index + 1, title: task.title, profile: task.profile, text: clip(task.text, 90),
      })),
      model: endpointLabel(this.botDir, { endpoint: cfg.endpoint, model: cfg.model, apiKeyEnv: cfg.apiKeyEnv }),
      config: {
        maxThreads: cfg.maxThreads,
        reserveIdle: cfg.reserveIdle,
        onFull: cfg.onFull,
        allowWork: cfg.allowWork,
        maxSteps: cfg.maxSteps,
        commandTimeoutSec: cfg.commandTimeoutSec,
        historyTurns: cfg.historyTurns,
        maxTokens: cfg.maxTokens,
        temperature: cfg.temperature,
        timeoutSec: cfg.timeoutSec,
      },
    };
  }

  private async panelStop(id: string): Promise<{ ok: boolean; snapshot?: Record<string, unknown>; error?: string }> {
    const thread = this.threads.get(id);
    if (!thread) return { ok: false, error: `没有 ${id} 这条线程` };
    // 面板停掉也留一份进度，便于之后 resume_from 接上。
    this.progressCache.set(id, thread.progress());
    thread.dispose();
    this.threads.delete(id);
    this.workspaces.delete(id);
    this.pool.remove(id);
    this.dispatchQueue();
    this.ensureReserve();
    this.saveSoon();
    return { ok: true, snapshot: this.snapshot() };
  }

  private async panelDowngrade(id: string): Promise<{ ok: boolean; snapshot?: Record<string, unknown>; error?: string }> {
    const thread = this.threads.get(id);
    if (!thread) return { ok: false, error: `没有 ${id} 这条线程` };
    if (thread.profile !== 'work') return { ok: false, error: `${id} 已经是 think 档` };
    thread.downgrade();
    this.workspaces.delete(id);
    this.saveSoon();
    return { ok: true, snapshot: this.snapshot() };
  }

  // ── 落盘 ────────────────────────────────────────────────────────────────

  private load(): void {
    try {
      if (!existsSync(this.stateFile)) {
        this.host?.log.info('多线程：没有线程存档，从空池开始', { state: this.stateFile });
        return;
      }
      const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<StoredState>;
      if (!raw || raw.version !== 1 || !Array.isArray(raw.threads)) {
        this.host?.log.warn('多线程：线程存档格式不认识，从空池开始', { state: this.stateFile });
        return;
      }
      this.seq = Math.max(0, Math.floor(Number(raw.seq) || 0));
      let restored = 0;
      for (const item of raw.threads) {
        if (!item || typeof item.id !== 'string' || !/^t\d+$/.test(item.id) || this.threads.has(item.id)) continue;
        const history = Array.isArray(item.history)
          ? item.history.filter((m): m is ModelMessage => !!m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string').slice(-80)
          : [];
        const thread = this.threadFor(item.id);
        thread.title = typeof item.title === 'string' ? item.title : '';
        thread.history = history;
        thread.lastReply = typeof item.lastReply === 'string' ? item.lastReply : '';
        // 重启后一律回到 think：工具权限不跨重启保留，要干活重新派 work。
        const numeric = Number(/^t(\d+)$/.exec(item.id)?.[1] ?? 0);
        if (Number.isFinite(numeric)) this.seq = Math.max(this.seq, numeric);
        restored++;
      }
      this.host?.log.info('多线程：线程存档已读回', { threads: restored, state: this.stateFile });
    } catch (error) {
      this.host?.log.warn('多线程：读取线程存档失败，从空池开始', { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 400);
    this.saveTimer.unref?.();
  }

  private saveNow(): void {
    const state: StoredState = {
      version: 1,
      seq: this.seq,
      threads: [...this.threads.values()].map((thread) => ({
        id: thread.id,
        title: thread.title,
        history: thread.history,
        lastReply: thread.lastReply,
      })),
    };
    try {
      mkdirSync(join(this.dataDir, 'threads'), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(state), 'utf8');
      renameSync(tmp, this.stateFile);
    } catch (error) {
      this.host?.log.warn('多线程：线程存档没写出去', { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
