/**
 * 一条线程：一段自己的对话历史，一次只处理一件事。
 *
 * 两种档位：
 *   · think —— 只调模型，不碰工具（旧行为）。
 *   · work  —— 带一套工作区工具：模型可以来回读写文件、跑命令，线程替它执行并把结果拼回对话，
 *              直到模型给出最终答复。工具循环有步数上限，cwd 与安全边界由 World 注入的执行器把关。
 *
 * 它不等模型返回就给调用方回话（start/tell 都是同步的），
 * 完成后通过 hooks 把结果交回 World——World 再把结果转成一条事件，
 * 由主 session 用桌宠自己的口吻说出来。
 *
 * 忙的时候收到插话不丢：进 inbox，手头这一轮答完就接着答。
 */
import { ModelError, type AgentMessage, type ModelMessage, type ToolCall, type ToolSpec, type TurnResult } from './model.ts';

export type ThreadState = 'idle' | 'running';
export type ThreadProfile = 'think' | 'work';

/** 失败分类，回报里要写清楚是哪一类。 */
export type FailureKind =
  | 'empty'
  | 'timeout'
  | 'canceled'
  | 'http'
  | 'network'
  | 'parse'
  | 'model'
  | 'tool'
  | 'steps'
  | 'unknown';

export class ThreadError extends Error {
  readonly kind: FailureKind;
  /** 失败前抢出来的中间结果（目前只有步数超限会带）。 */
  readonly partial?: string;

  constructor(kind: FailureKind, message: string, partial?: string) {
    super(message);
    this.name = 'ThreadError';
    this.kind = kind;
    this.partial = partial;
  }
}

/** 面板/回报里能看到的一次工具动作。 */
export interface ToolActivity {
  name: string;
  ok: boolean;
  at: number;
  ms: number;
  args: string;
  result: string;
}

export interface ToolRunResult {
  text: string;
  ok: boolean;
  /** 写/改成功后带上目标文件，线程用它累计「这次改了哪些文件」。 */
  changed?: { path: string; action: 'write' | 'edit' };
  /** 读成功后带上目标文件，线程用它累计「这次读到了哪些」。 */
  read?: string;
}

/** 一条线程这次任务留下的进度；失败时交回 World，用来拼回报、也用来接力。 */
export interface ThreadProgress {
  task: string;
  title: string;
  profile: ThreadProfile;
  cwd: string;
  steps: number;
  toolCalls: number;
  stepExtensions: number;
  changed: Array<{ path: string; action: 'write' | 'edit' }>;
  read: string[];
  recentTools: Array<{ name: string; ok: boolean }>;
  /** 已经产出的最后一段文本（模型中途说过的，或收尾时交的中间结果）。 */
  lastReply: string;
  /** 失败前抢出来的中间结果。 */
  partial: string;
}

export interface ThreadHooks {
  /** think 档的一次模型调用；messages 已含 instructions 之外的全部上下文。 */
  complete(messages: readonly ModelMessage[], signal: AbortSignal, threadId: string): Promise<string>;
  /** work 档的一次带工具调用。 */
  turn(messages: readonly AgentMessage[], tools: readonly ToolSpec[], signal: AbortSignal, threadId: string): Promise<TurnResult>;
  /** 执行一个工具调用。抛错由线程兜住并作为工具错误回给模型。 */
  callTool(name: string, args: Record<string, unknown>, signal: AbortSignal, threadId: string): Promise<ToolRunResult>;
  /** 这条线程此刻可用的工具（think 档返回空；work 档由 World 按全局开关给）。 */
  toolSpecs(threadId: string): ToolSpec[];
  /** 一次任务里最多几步工具调用。 */
  maxSteps(): number;
  /** 线程答完一句。World 在这里推事件、落盘。 */
  onReply(thread: Thread, reply: string, input: string): void | Promise<void>;
  /** 一次调用失败。 */
  onError(thread: Thread, error: ThreadError, input: string): void | Promise<void>;
  /** 线程空了（inbox 清空、回到 idle）。 */
  onIdle(thread: Thread): void;
  /** 历史保留几轮（一问一答算一轮）。 */
  historyTurns(): number;
}

/** 面板要的一条线程快照。 */
export interface ThreadSnapshot {
  id: string;
  title: string;
  state: ThreadState;
  profile: ThreadProfile;
  cwd: string;
  task: string;
  startedAt: number | null;
  elapsedMs: number;
  steps: number;
  toolCalls: number;
  tools: ToolActivity[];
  /** 这条任务里线程写/改过的文件；主流程据此判断自己有没有被盖。 */
  changed: Array<{ path: string; action: 'write' | 'edit'; at: number }>;
  /** 这条任务里读过的文件；失败时交给主流程判断做到哪一步。 */
  readFiles: string[];
  /** 这次任务被自动放宽过几次步数。 */
  stepExtensions: number;
  /** 这次任务当前生效的步数上限。 */
  stepLimit: number;
  replies: number;
  pending: number;
  lastReply: string;
  lastError: string;
  failureKind: FailureKind | null;
  history: number;
}

/** 步数用满时的自动放宽：每次至少 +8 或 +50%，最多两次，硬上限 64。 */
const STEP_EXTEND_MIN = 8;
const STEP_EXTEND_TIMES = 2;
const STEP_HARD_CAP = 64;

const trim = (text: string, max: number): string => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** 没给标题时，拿第一句话当标题。 */
export function titleOf(text: string, max = 28): string {
  return trim(text, max) || '(空任务)';
}

export class Thread {
  readonly id: string;
  private readonly hooks: ThreadHooks;
  title = '';
  state: ThreadState = 'idle';
  profile: ThreadProfile = 'think';
  cwd = '';
  task = '';
  startedAt: number | null = null;
  lastReply = '';
  lastError = '';
  failureKind: FailureKind | null = null;
  replies = 0;
  steps = 0;
  toolCalls = 0;
  recentTools: ToolActivity[] = [];
  /** 这次任务里写/改过的文件（按发生顺序）。 */
  changedFiles: Array<{ path: string; action: 'write' | 'edit'; at: number }> = [];
  /** 这次任务里读过的文件（按发生顺序，去重）。 */
  readFiles: string[] = [];
  /** 这次任务被自动放宽过几次步数。 */
  stepExtensions = 0;
  /** 这次任务当前生效的步数上限；0 表示用配置默认值。 */
  stepLimit = 0;
  history: ModelMessage[] = [];
  private inbox: string[] = [];
  private abort: AbortController | null = null;
  private disposed = false;
  private pumping = false;

  constructor(id: string, hooks: ThreadHooks) {
    this.id = id;
    this.hooks = hooks;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get pending(): number {
    return this.inbox.length;
  }

  /** 新任务：清掉旧上下文，从这一句重新开始。忙时按插话处理，不打断当前这轮。 */
  start(text: string, title?: string, opts: { profile?: ThreadProfile; cwd?: string; maxSteps?: number } = {}): void {
    if (this.disposed) return;
    const clean = text.trim();
    if (!clean) return;
    if (this.state === 'running' || this.pumping) {
      this.inbox.push(clean);
      return;
    }
    this.history = [];
    this.title = title?.trim() || titleOf(clean);
    this.task = clean;
    this.profile = opts.profile === 'work' ? 'work' : 'think';
    this.cwd = opts.cwd ?? '';
    this.lastReply = '';
    this.lastError = '';
    this.failureKind = null;
    this.steps = 0;
    this.toolCalls = 0;
    this.recentTools = [];
    this.changedFiles = [];
    this.readFiles = [];
    this.stepExtensions = 0;
    this.stepLimit = typeof opts.maxSteps === 'number' && Number.isFinite(opts.maxSteps)
      ? Math.max(1, Math.floor(opts.maxSteps))
      : 0;
    this.inbox = [clean];
    void this.pump();
  }

  /** 插话/追问：保留上下文，排进同一条线程。 */
  tell(text: string): void {
    if (this.disposed) return;
    const clean = text.trim();
    if (!clean) return;
    this.inbox.push(clean);
    void this.pump();
  }

  /**
   * 立即降级为 think：手头这一步跑完，下一轮就不给工具了，模型只能把已知结果说出来。
   * 已经发出去的那次模型请求不会被中断。
   */
  downgrade(): void {
    this.profile = 'think';
  }

  /** 中止并作废这条线程；之后不会再回调 onIdle。 */
  dispose(): void {
    this.disposed = true;
    this.inbox = [];
    this.abort?.abort(new Error('thread disposed'));
    this.abort = null;
    this.state = 'idle';
    this.startedAt = null;
  }

  snapshot(): ThreadSnapshot {
    return {
      id: this.id,
      title: this.title,
      state: this.state,
      profile: this.profile,
      cwd: this.cwd,
      task: this.task,
      startedAt: this.startedAt,
      elapsedMs: this.startedAt === null ? 0 : Date.now() - this.startedAt,
      steps: this.steps,
      toolCalls: this.toolCalls,
      tools: this.recentTools.slice(-4),
      changed: this.changedFiles.map((file) => ({ ...file })),
      readFiles: this.readFiles.slice(),
      stepExtensions: this.stepExtensions,
      stepLimit: this.stepLimit,
      replies: this.replies,
      pending: this.inbox.length,
      lastReply: trim(this.lastReply, 240),
      lastError: trim(this.lastError, 240),
      failureKind: this.failureKind,
      history: this.history.length,
    };
  }

  /** 这次任务的进度记录；失败回报和 resume 都用它。 */
  progress(partial = ''): ThreadProgress {
    const actions = new Map<string, 'write' | 'edit'>();
    for (const file of this.changedFiles) actions.set(file.path, file.action);
    return {
      task: this.task,
      title: this.title,
      profile: this.profile,
      cwd: this.cwd,
      steps: this.steps,
      toolCalls: this.toolCalls,
      stepExtensions: this.stepExtensions,
      changed: [...actions].map(([path, action]) => ({ path, action })),
      read: this.readFiles.slice(),
      recentTools: this.recentTools.slice(-6).map((tool) => ({ name: tool.name, ok: tool.ok })),
      lastReply: this.lastReply,
      partial: partial.trim(),
    };
  }

  private trimHistory(): void {
    const keep = Math.max(2, this.hooks.historyTurns() * 2);
    if (this.history.length <= keep) return;
    for (let i = this.history.length - keep; i < this.history.length; i++) {
      if (this.history[i].role === 'user') {
        this.history = this.history.slice(i);
        return;
      }
    }
    this.history = this.history.slice(-keep);
  }

  /** 把已保存的纯文本历史转成这一轮的工具对话起点。 */
  private wireFromHistory(): AgentMessage[] {
    return this.history.map((message) => (
      message.role === 'user'
        ? { role: 'user', text: message.text }
        : { role: 'assistant', text: message.text, toolCalls: [] }
    ));
  }

  /** work 档：模型要工具就跑工具，把结果拼回去，直到它给出最终答复。 */
  private async runWithTools(signal: AbortSignal): Promise<string> {
    const wire = this.wireFromHistory();
    let max = this.stepLimit > 0 ? this.stepLimit : Math.max(1, Math.floor(this.hooks.maxSteps()));
    this.stepLimit = max;
    const hardCap = Math.max(max, STEP_HARD_CAP);
    for (;;) {
      if (this.disposed) throw new ThreadError('canceled', '线程已停掉');
      if (this.steps >= max) {
        // 还有进展就自动放宽；放宽到硬上限仍做不完，才收尾失败。
        if (this.stepExtensions < STEP_EXTEND_TIMES && max < hardCap && this.hasProgress()) {
          max = Math.min(hardCap, Math.max(max + STEP_EXTEND_MIN, Math.ceil(max * 1.5)));
          this.stepLimit = max;
          this.stepExtensions++;
          continue;
        }
        const partial = await this.wrapUp(wire, signal);
        const changed = this.changedSummary();
        throw new ThreadError(
          'steps',
          `工具调用超过 ${max} 步，还没做完（已用 ${this.steps} 步 / ${this.toolCalls} 次工具调用${changed ? `；${changed}` : ''}）`,
          partial,
        );
      }
      this.steps++;
      // 每步现取：面板把线程降级后，下一次请求立刻不带工具。
      const tools = this.profile === 'work' ? this.hooks.toolSpecs(this.id) : [];
      const turn = await this.hooks.turn(wire, tools, signal, this.id);
      if (turn.text) this.lastReply = turn.text;
      if (turn.toolCalls.length === 0) {
        if (!turn.text.trim()) throw new ThreadError('empty', '模型返回了空内容');
        return turn.text;
      }
      wire.push({ role: 'assistant', text: turn.text, toolCalls: turn.toolCalls });
      for (const call of turn.toolCalls) {
        if (this.disposed) throw new ThreadError('canceled', '线程已停掉');
        const result = this.profile === 'work'
          ? await this.runTool(call, signal)
          : { text: `线程已降级为只思考，${call.name} 没有执行。`, ok: false };
        wire.push({ role: 'tool', callId: call.id, name: call.name, text: result.text });
      }
    }
  }

  /** 最近有没有真的做成过什么；只用来决定要不要自动放宽步数。 */
  private hasProgress(): boolean {
    return this.changedFiles.length > 0 || this.recentTools.some((tool) => tool.ok);
  }

  /** 给失败回报用的一句「已改哪些文件」。 */
  private changedSummary(): string {
    if (this.changedFiles.length === 0) return '';
    const paths = [...new Set(this.changedFiles.map((file) => file.path))];
    return `已改 ${paths.length} 个文件：${paths.slice(0, 8).join('、')}${paths.length > 8 ? ' 等' : ''}`;
  }

  /** 到硬上限前，先让模型拿现有结果写一版中间总结；失败也不影响原本的步骤超限回报。 */
  private async wrapUp(wire: readonly AgentMessage[], signal: AbortSignal): Promise<string> {
    if (this.disposed) return '';
    try {
      const turn = await this.hooks.turn(wire, [], signal, this.id);
      return (turn.text ?? '').trim();
    } catch {
      return '';
    }
  }

  private async runTool(call: ToolCall, signal: AbortSignal): Promise<ToolRunResult> {
    const started = Date.now();
    let args: Record<string, unknown>;
    try {
      const parsed: unknown = call.arguments ? JSON.parse(call.arguments) : {};
      args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      const result = { text: `工具 ${call.name} 的参数不是合法 JSON：${trim(call.arguments, 120)}`, ok: false };
      this.recordTool(call, call.arguments, result, Date.now() - started);
      return result;
    }
    let result: ToolRunResult;
    try {
      result = await this.hooks.callTool(call.name, args, signal, this.id);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      result = { text: `工具 ${call.name} 出错：${detail}`, ok: false };
    }
    this.recordTool(call, call.arguments, result, Date.now() - started);
    if (result.ok && result.changed) this.changedFiles.push({ ...result.changed, at: Date.now() });
    if (result.ok && result.read && !this.readFiles.includes(result.read)) this.readFiles.push(result.read);
    return result;
  }

  private recordTool(call: ToolCall, rawArgs: string, result: ToolRunResult, ms: number): void {
    this.toolCalls++;
    this.recentTools.push({
      name: call.name,
      ok: result.ok,
      at: Date.now(),
      ms,
      args: trim(rawArgs, 160),
      result: trim(result.text, 240),
    });
    if (this.recentTools.length > 8) this.recentTools = this.recentTools.slice(-8);
  }

  private classify(error: unknown, signal: AbortSignal): FailureKind {
    if (error instanceof ThreadError) return error.kind;
    if (error instanceof ModelError) return error.kind === 'model' ? 'model' : error.kind;
    if (signal.aborted || this.disposed) return 'canceled';
    const message = error instanceof Error ? error.message : String(error);
    if (/超时|timeout/i.test(message)) return 'timeout';
    return 'model';
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.disposed) return;
    if (this.state === 'running') return;
    if (this.inbox.length === 0) return;
    this.pumping = true;
    this.state = 'running';
    this.startedAt = Date.now();
    this.abort = new AbortController();
    const signal = this.abort.signal;
    try {
      while (this.inbox.length > 0 && !this.disposed) {
        const input = this.inbox.shift()!;
        this.task = input;
        this.steps = 0;
        this.history.push({ role: 'user', text: input });
        this.trimHistory();
        try {
          const reply = this.profile === 'work' && this.hooks.toolSpecs(this.id).length > 0
            ? await this.runWithTools(signal)
            : await this.hooks.complete([...this.history], signal, this.id);
          if (this.disposed) return;
          this.history.push({ role: 'assistant', text: reply });
          this.trimHistory();
          this.lastReply = reply;
          this.lastError = '';
          this.failureKind = null;
          this.replies++;
          await this.hooks.onReply(this, reply, input);
        } catch (error) {
          if (this.disposed) return;
          const kind = this.classify(error, signal);
          const message = error instanceof Error ? error.message : String(error);
          const failure = error instanceof ThreadError ? error : new ThreadError(kind, message);
          this.lastError = message;
          this.failureKind = kind;
          try {
            await this.hooks.onError(this, failure, input);
          } catch {
            /* 回调自己的异常不再往外抛 */
          }
        }
      }
    } finally {
      this.pumping = false;
      if (!this.disposed) {
        this.state = 'idle';
        this.startedAt = null;
        this.abort = null;
        try {
          this.hooks.onIdle(this);
        } catch {
          /* onIdle 的异常不影响线程本身 */
        }
      }
    }
  }
}
