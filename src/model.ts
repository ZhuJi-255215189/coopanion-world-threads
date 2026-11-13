/**
 * 线程自己的模型调用：不经过 Core 的主 session，所以才能并行。
 *
 * 端点默认跟随部署当前激活的 provider（读 config.json → providers/<名字>/config.json），
 * 也允许在扩展配置里单独指定。协议先按 Responses（DeepSeek 等 Coo 端点走这个），
 * 遇到 404/405 自动退回 Chat Completions，并记住这条端点的选择。
 *
 * 两种调用形态：
 *   · complete()     —— think 档：一次纯文本请求，不带动具（保持旧行为）。
 *   · completeTurn() —— work 档：带 tools 的一次请求，返回文本 + function calls；
 *                       线程自己执行工具，再把结果拼回历史继续问。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ModelMessage {
  role: 'user' | 'assistant';
  text: string;
}

/** 模型发起的一次工具调用。arguments 是原始 JSON 字符串，由执行方解析。 */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** 给模型的工具声明。 */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 一轮里模型的输出：文本 + 它想调用的工具（可能为空）。 */
export interface AssistantTurn {
  role: 'assistant';
  text: string;
  toolCalls: ToolCall[];
}

/** 工具执行结果，按协议回给模型。 */
export interface ToolResultMessage {
  role: 'tool';
  callId: string;
  name: string;
  text: string;
}

export type AgentMessage = ModelMessage | AssistantTurn | ToolResultMessage;

export interface EndpointConfig {
  endpoint: string;
  model: string;
  apiKeyEnv: string;
}

export interface ResolvedEndpoint {
  baseUrl: string;
  model: string;
  apiKey: string;
  /** 说明这条端点从哪儿来，给面板与报错用。 */
  source: string;
}

export interface CompleteOptions {
  instructions: string;
  messages: readonly ModelMessage[];
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface TurnOptions {
  instructions: string;
  messages: readonly AgentMessage[];
  tools: readonly ToolSpec[];
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** 与 Cortico 的 LLMUsage 同形，World 通过 reportUsage 交给宿主记账。 */
export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  reasoningTokens?: number;
}

export interface CompletionResult {
  text: string;
  usage?: ModelUsage;
}

export interface TurnResult {
  text: string;
  toolCalls: ToolCall[];
  usage?: ModelUsage;
}

/** 失败分类：线程用它把「为什么没做成」说清楚。 */
export type ModelFailureKind = 'empty' | 'timeout' | 'canceled' | 'http' | 'network' | 'parse' | 'unknown';

export class ModelError extends Error {
  readonly kind: ModelFailureKind;
  readonly status?: number;

  constructor(message: string, kind: ModelFailureKind, status?: number) {
    super(message);
    this.name = 'ModelError';
    this.kind = kind;
    this.status = status;
  }
}

type Protocol = 'responses' | 'chat';

const protocolCache = new Map<string, Protocol>();

function readJson(file: string): Record<string, unknown> | null {
  try {
    if (!existsSync(file)) return null;
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** 与 Cortico 的 secretReader 同序：非空进程变量优先，其次文件里那一行，取到首个空白为止。 */
function readSecret(files: readonly string[], name: string): string {
  const fromEnv = process.env[name];
  if (fromEnv) return fromEnv;
  const pattern = new RegExp(`^[ \\t]*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*=[ \\t]*(\\S+)`, 'm');
  for (const file of files) {
    if (!existsSync(file)) continue;
    try {
      const matched = pattern.exec(readFileSync(file, 'utf8'));
      if (matched) return matched[1];
    } catch {
      /* 读不了就当没有 */
    }
  }
  return '';
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/**
 * 解析这次要用的端点。botDir 是部署目录；provider 目录在它的同级 `providers/` 下。
 * 返回 error 时不抛：World 会把它显示在面板里，并在每次调用时重试解析。
 */
export function resolveEndpoint(botDir: string, cfg: EndpointConfig): { endpoint?: ResolvedEndpoint; error?: string } {
  const deploy = readJson(join(botDir, 'config.json')) ?? {};
  const active = str(deploy.activeProvider);
  const providersRoot = join(botDir, '..', 'providers');
  const providerConf = active ? (readJson(join(providersRoot, active, 'config.json')) ?? {}) : {};
  const spec = providerConf.spec && typeof providerConf.spec === 'object' ? providerConf.spec as Record<string, unknown> : {};

  const baseUrl = (cfg.endpoint || str(providerConf.baseUrl) || '').replace(/\/+$/, '');
  const model = cfg.model || str(spec.model) || '';
  const secretName = cfg.apiKeyEnv || str(providerConf.secret) || '';
  const files = active ? [join(providersRoot, active, '.env'), join(botDir, '.env')] : [join(botDir, '.env')];
  const apiKey = secretName ? readSecret(files, secretName) : '';

  const source = cfg.endpoint
    ? '扩展配置里的端点'
    : active
      ? `当前 provider「${active}」`
      : '没有可用的 provider';

  if (!baseUrl) return { error: '找不到模型端点：请先在设置里配置一个 provider，或在扩展配置里填端点地址。' };
  if (!model) return { error: '找不到模型名：请在 provider 里选模型，或在扩展配置里填模型名。' };
  // 没声明 secret 的端点（本机 llamacpp 这类）允许不带鉴权；声明了却读不到才算错。
  if (secretName && !apiKey) {
    return { error: `找不到模型密钥（${secretName}）：请在设置的 provider 页填写，或在扩展配置里指定密钥变量名。` };
  }
  return { endpoint: { baseUrl, model, apiKey, source } };
}

/** 面板上能说的端点信息，不含密钥。 */
export function endpointLabel(botDir: string, cfg: EndpointConfig): { host: string; model: string; source: string; ready: boolean; error?: string } {
  const { endpoint, error } = resolveEndpoint(botDir, cfg);
  if (!endpoint) return { host: '', model: cfg.model, source: '', ready: false, error };
  let host = endpoint.baseUrl;
  try { host = new URL(endpoint.baseUrl).host; } catch { /* 保留原文 */ }
  return { host, model: endpoint.model, source: endpoint.source, ready: true };
}

function abortPair(timeoutMs: number, outer?: AbortSignal): { signal: AbortSignal; clear: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('timeout'));
  }, Math.max(1000, timeoutMs));
  const onOuter = () => controller.abort(outer?.reason);
  if (outer) {
    if (outer.aborted) controller.abort(outer.reason);
    else outer.addEventListener('abort', onOuter, { once: true });
  }
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuter);
    },
    timedOut: () => timedOut,
  };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function usageOf(raw: unknown, protocol: Protocol): ModelUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const details = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});
  const input = protocol === 'responses' ? num(u.input_tokens) : num(u.prompt_tokens);
  const output = protocol === 'responses' ? num(u.output_tokens) : num(u.completion_tokens);
  const cache = protocol === 'responses'
    ? num(details(u.input_tokens_details).cached_tokens)
    : num(details(u.prompt_tokens_details).cached_tokens);
  const reasoning = protocol === 'responses'
    ? num(details(u.output_tokens_details).reasoning_tokens)
    : num(details(u.completion_tokens_details).reasoning_tokens);
  if (input === 0 && output === 0) return undefined;
  return {
    promptTokens: input,
    completionTokens: output,
    cacheHitTokens: Math.min(cache, input),
    cacheMissTokens: Math.max(0, input - Math.min(cache, input)),
    reasoningTokens: reasoning,
  };
}

/** 内部消息可能只有文本（think 档的历史），取工具调用时兜底成空数组。 */
function callsOf(message: ModelMessage | AssistantTurn): readonly ToolCall[] {
  const calls = (message as AssistantTurn).toolCalls;
  return Array.isArray(calls) ? calls : [];
}

/** 把内部消息序列化成 Responses 的 input 数组（含 function_call / function_call_output）。 */
function toResponsesInput(messages: readonly AgentMessage[]): unknown[] {
  const items: unknown[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      items.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: message.text }] });
    } else if (message.role === 'assistant') {
      if (message.text) {
        items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: message.text }] });
      }
      for (const call of callsOf(message)) {
        items.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.arguments });
      }
    } else {
      items.push({ type: 'function_call_output', call_id: message.callId, output: message.text });
    }
  }
  return items;
}

/** 把内部消息序列化成 Chat Completions 的 messages（含 tool_calls / tool）。 */
function toChatMessages(messages: readonly AgentMessage[], instructions: string): unknown[] {
  const list: unknown[] = [{ role: 'system', content: instructions }];
  for (const message of messages) {
    if (message.role === 'user') {
      list.push({ role: 'user', content: message.text });
    } else if (message.role === 'assistant') {
      const calls = callsOf(message);
      list.push({
        role: 'assistant',
        content: message.text || null,
        ...(calls.length
          ? { tool_calls: calls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) }
          : {}),
      });
    } else {
      list.push({ role: 'tool', tool_call_id: message.callId, content: message.text });
    }
  }
  return list;
}

function toTools(tools: readonly ToolSpec[], protocol: Protocol): unknown[] | undefined {
  if (tools.length === 0) return undefined;
  return protocol === 'responses'
    ? tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters }))
    : tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
}

function parseResponsesTurn(data: Record<string, unknown>): TurnResult {
  if (data.error && typeof data.error === 'object') {
    throw new Error(str((data.error as Record<string, unknown>).message) || '模型返回了错误');
  }
  const output = Array.isArray(data.output) ? data.output : [];
  const parts: string[] = [];
  const toolCalls: ToolCall[] = [];
  let index = 0;
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    if (entry.type === 'function_call') {
      toolCalls.push({
        id: str(entry.call_id) || str(entry.id) || `call_${index++}`,
        name: str(entry.name),
        arguments: typeof entry.arguments === 'string' ? entry.arguments : JSON.stringify(entry.arguments ?? {}),
      });
      continue;
    }
    if (entry.type !== 'message') continue;
    const content = Array.isArray(entry.content) ? entry.content : [];
    for (const piece of content) {
      if (!piece || typeof piece !== 'object') continue;
      const part = piece as Record<string, unknown>;
      if (part.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
    }
  }
  return { text: parts.join('\n').trim(), toolCalls, usage: usageOf(data.usage, 'responses') };
}

function parseChatTurn(data: Record<string, unknown>): TurnResult {
  const choices = Array.isArray(data.choices) ? data.choices : [];
  const message = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>).message : null;
  const usage = usageOf(data.usage, 'chat');
  if (!message || typeof message !== 'object') return { text: '', toolCalls: [], usage };
  const content = (message as Record<string, unknown>).content;
  let text = '';
  if (typeof content === 'string') text = content.trim();
  else if (Array.isArray(content)) {
    text = content
      .map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string' ? String((part as Record<string, unknown>).text) : ''))
      .join('')
      .trim();
  }
  const rawCalls = Array.isArray((message as Record<string, unknown>).tool_calls) ? (message as Record<string, unknown>).tool_calls as unknown[] : [];
  const toolCalls: ToolCall[] = [];
  let index = 0;
  for (const item of rawCalls) {
    if (!item || typeof item !== 'object') continue;
    const call = item as Record<string, unknown>;
    const fn = call.function && typeof call.function === 'object' ? call.function as Record<string, unknown> : {};
    toolCalls.push({
      id: str(call.id) || `call_${index++}`,
      name: str(fn.name),
      arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    });
  }
  return { text, toolCalls, usage };
}

function headers(endpoint: ResolvedEndpoint): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {}),
  };
}

interface WireOptions {
  instructions: string;
  messages: readonly AgentMessage[];
  tools: readonly ToolSpec[];
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

async function callOnce(endpoint: ResolvedEndpoint, opts: WireOptions, protocol: Protocol): Promise<TurnResult> {
  const body = protocol === 'responses'
    ? {
        model: endpoint.model,
        instructions: opts.instructions,
        input: toResponsesInput(opts.messages),
        ...(opts.tools.length ? { tools: toTools(opts.tools, protocol), tool_choice: 'auto' } : {}),
        store: false,
        stream: false,
        max_output_tokens: opts.maxTokens,
        temperature: opts.temperature,
      }
    : {
        model: endpoint.model,
        messages: toChatMessages(opts.messages, opts.instructions),
        ...(opts.tools.length ? { tools: toTools(opts.tools, protocol), tool_choice: 'auto' } : {}),
        stream: false,
        max_tokens: opts.maxTokens,
        temperature: opts.temperature,
      };
  const path = protocol === 'responses' ? '/responses' : '/chat/completions';
  const pair = abortPair(opts.timeoutMs, opts.signal);
  try {
    const response = await fetch(`${endpoint.baseUrl}${path}`, {
      method: 'POST',
      headers: headers(endpoint),
      body: JSON.stringify(body),
      signal: pair.signal,
    });
    const raw = await response.text();
    if (!response.ok) {
      const error = new ModelError(`HTTP ${response.status}: ${raw.replace(/\s+/g, ' ').slice(0, 400)}`, 'http', response.status);
      throw error;
    }
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new ModelError(`返回的不是 JSON：${raw.slice(0, 200)}`, 'parse');
    }
    return protocol === 'responses' ? parseResponsesTurn(data) : parseChatTurn(data);
  } catch (error) {
    if (error instanceof ModelError) throw error;
    if (pair.timedOut()) throw new ModelError('模型请求超时', 'timeout');
    if (opts.signal?.aborted) throw new ModelError('模型请求已取消', 'canceled');
    if (error instanceof Error && error.name === 'AbortError') throw new ModelError('模型请求超时', 'timeout');
    throw new ModelError(error instanceof Error ? error.message : String(error), 'network');
  } finally {
    pair.clear();
  }
}

async function request(endpoint: ResolvedEndpoint, opts: WireOptions): Promise<TurnResult> {
  const cacheKey = `${endpoint.baseUrl}|${endpoint.model}`;
  let protocol: Protocol = protocolCache.get(cacheKey) ?? 'responses';
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await callOnce(endpoint, opts, protocol);
    } catch (error) {
      lastError = error;
      const status = (error as { status?: number }).status;
      if ((status === 404 || status === 405) && protocol === 'responses') {
        protocol = 'chat';
        protocolCache.set(cacheKey, protocol);
        continue;
      }
      const retryable = status === undefined || status === 429 || status >= 500;
      if (attempt === 1 && retryable) {
        await sleep(1200);
        continue;
      }
      break;
    }
  }
  const kind = lastError instanceof ModelError ? lastError.kind : 'unknown';
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  const status = (lastError as { status?: number })?.status;
  throw new ModelError(status ? `模型请求失败（HTTP ${status}）：${message.replace(/^HTTP \d+: /, '')}` : `模型请求失败：${message}`, kind, status);
}

/** think 档：一次纯文本调用。空文本仍按失败处理（与旧版一致）。 */
export async function complete(endpoint: ResolvedEndpoint, opts: CompleteOptions): Promise<CompletionResult> {
  const result = await request(endpoint, {
    instructions: opts.instructions,
    messages: opts.messages,
    tools: [],
    maxTokens: opts.maxTokens,
    temperature: opts.temperature,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  });
  if (!result.text) throw new ModelError('模型返回了空内容', 'empty');
  return { text: result.text, usage: result.usage };
}

/** work 档：一次带工具的调用；文本可以为空（这时 toolCalls 必须有内容）。 */
export async function completeTurn(endpoint: ResolvedEndpoint, opts: TurnOptions): Promise<TurnResult> {
  const result = await request(endpoint, {
    instructions: opts.instructions,
    messages: opts.messages,
    tools: opts.tools,
    maxTokens: opts.maxTokens,
    temperature: opts.temperature,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
  });
  if (!result.text && result.toolCalls.length === 0) throw new ModelError('模型返回了空内容', 'empty');
  return result;
}
