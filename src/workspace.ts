/**
 * 线程的「work」档工具：在派活时给的 cwd 里读、写、改、列目录、搜索、跑 PowerShell。
 *
 * 三条硬边界，任何一条不满足就返回工具错误、不执行：
 *   1. 路径解析（含软链接）之后必须仍在 cwd 之内；
 *   2. 不能碰 .env、密钥、私钥、credentials 这类文件，也不能碰部署的 providers/.env；
 *   3. 跑命令时剔除进程环境里的密钥变量，并拒绝明显在翻密钥文件的命令。
 *
 * 这里不碰 Cortico、不碰 World：只是一个纯执行器，方便单测。
 */
import { spawn } from 'node:child_process';
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** 工具声明（JSON Schema），与 Cortico 的 ToolSchema 同形，可直接交给模型。 */
export interface WorkToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 一次工具调用的结果。ok=false 表示没做成，text 里写清原因，模型可以自己纠正。 */
export interface WorkToolResult {
  text: string;
  ok: boolean;
  /** 写/改成功后带上目标文件，World 用它拼「这次改了哪些文件」。 */
  changed?: { path: string; action: 'write' | 'edit' };
  /** 读成功后带上目标文件，失败回报里用它拼「读到了哪些」。 */
  read?: string;
}

export interface WorkspaceToolOptions {
  /** 线程的工作目录；所有相对路径都以它为根。 */
  cwd: string;
  /**
   * 一律不许读写的绝对路径（部署的 .env、providers 目录、线程自己的存档等）。
   * 命中时直接拒绝，即使它们在 cwd 里。
   */
  protectedPaths?: readonly string[];
  /** 单次读文件最多读多少字节。 */
  maxReadBytes?: number;
  /** 单次工具结果最多回给模型多少字符。 */
  maxOutputChars?: number;
  /** run_powershell 的默认超时（秒）。 */
  commandTimeoutSec?: number;
}

const READ_DEFAULT_LINES = 400;
const READ_MAX_LINES = 2000;
const LIST_LIMIT = 120;
const SEARCH_LIMIT = 50;
const SEARCH_SCAN_FILES = 5000;
const SEARCH_FILE_BYTES = 1_000_000;
const CMD_DEFAULT_TIMEOUT = 60;
const CMD_MAX_TIMEOUT = 600;
const CMD_OUTPUT_CHARS = 8000;

/** 文件名本身就像密钥，一律拒绝。.env.example 这类模板不算。 */
const SECRET_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:$|\.(?!example$).+)$/i,
  /^\.env\.example$/i, // 模板允许，下面会先放行
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /\.(?:pem|key|pfx|p12|jks|keystore|kdbx)$/i,
  /^(?:credentials?|secrets?|passwords?|tokens?)(?:\.[a-z0-9]+)?$/i,
  /^\.secrets?$/i,
  /^\.npmrc$/i,
];

/** 明显在翻密钥文件的命令，直接拒绝。.env.example 这类模板放行。 */
const SECRET_COMMAND_PATTERNS: readonly RegExp[] = [
  /\.env\b(?!\.example)/i,
  /\bid_(?:rsa|ed25519)\b/i,
  /\.(?:pem|pfx|p12|jks|kdbx)\b/i,
  /\bcredentials\b/i,
];

const SECRET_ENV_NAME = /(?:api[_-]?key|token|secret|password|passwd|credential|auth)/i;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n…（后略，共 ${text.length} 字符）` : text);

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Windows 的路径大小写不敏感；统一小写比较。 */
function sameOrInside(root: string, target: string): boolean {
  return inside(root.toLowerCase(), target.toLowerCase());
}

function stripQuotes(text: string): string {
  const clean = text.trim();
  if (clean.length >= 2 && ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'")))) {
    return clean.slice(1, -1);
  }
  return clean;
}

/** 文本文件的基本判断：有 NUL 就当作二进制，不让读。 */
function looksBinary(bytes: Buffer): boolean {
  const probe = bytes.subarray(0, Math.min(bytes.length, 4096));
  for (const byte of probe) if (byte === 0) return true;
  return false;
}

/** 对可能还不存在的路径求真实路径：找最近的已存在祖先做 realpath，再接上剩余段。 */
function realishPath(abs: string): string {
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

export class WorkspaceTools {
  readonly cwd: string;
  private readonly protectedPaths: string[];
  private readonly maxReadBytes: number;
  private readonly maxOutputChars: number;
  private readonly commandTimeoutSec: number;
  /** 每个文件最后一次被线程读/写时的版本戳；写之前用它发现别处的改动。 */
  private readonly seen = new Map<string, { mtimeMs: number; size: number }>();

  constructor(opts: WorkspaceToolOptions) {
    const raw = resolve(opts.cwd);
    if (!existsSync(raw)) throw new Error(`工作目录不存在：${raw}`);
    if (!statSync(raw).isDirectory()) throw new Error(`工作目录不是文件夹：${raw}`);
    this.cwd = realpathSync.native(raw);
    this.protectedPaths = (opts.protectedPaths ?? []).map((p) => realishPath(resolve(p)));
    this.maxReadBytes = Math.max(4096, Math.floor(opts.maxReadBytes ?? 256 * 1024));
    this.maxOutputChars = Math.max(2000, Math.floor(opts.maxOutputChars ?? 24_000));
    this.commandTimeoutSec = Math.max(1, Math.floor(opts.commandTimeoutSec ?? CMD_DEFAULT_TIMEOUT));
  }

  /** 给模型的工具声明。think 档不调用这个。 */
  specs(): WorkToolSpec[] {
    return [
      {
        name: 'read_file',
        description: '读工作目录里的一个文本文件，按行返回。读大文件时给 offset/limit 分段看。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: '相对工作目录的路径，如 src/index.ts。' },
            offset: { type: 'integer', description: '从第几行开始（1 起），默认 1。' },
            limit: { type: 'integer', description: '读多少行，默认 400，最多 2000。' },
          },
          required: ['path'],
        },
      },
      {
        name: 'write_file',
        description:
          '在工作目录里新建或整体覆盖一个文本文件；会自动建父目录。'
          + '覆盖已存在的文件前必须先 read_file 过它——如果读完之后别处又改过，会拒绝并要求重读，避免把别人的改动盖掉。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: '相对工作目录的路径。' },
            content: { type: 'string', description: '写进去的完整内容。' },
            expected_mtime: { type: 'string', description: '可选：只在这个文件的修改时间仍是你期望的时候才写（ISO 时间或毫秒时间戳）。' },
          },
          required: ['path', 'content'],
        },
      },
      {
        name: 'edit_file',
        description: '把文件里的一段文本替换成另一段。旧文本必须在文件里出现；出现多次时要么加 replace_all，要么多带几行上下文。读完原文之后别处改过这个文件，会被拒绝并提示重读。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', description: '相对工作目录的路径。' },
            old_string: { type: 'string', description: '要替换掉的原文（尽量唯一）。' },
            new_string: { type: 'string', description: '替换成的新文本。' },
            replace_all: { type: 'boolean', description: '原文出现多次时是否全部替换，默认 false。' },
            expected_mtime: { type: 'string', description: '可选：只在这个文件的修改时间仍是你期望的时候才改。' },
          },
          required: ['path', 'old_string', 'new_string'],
        },
      },
      {
        name: 'list_dir',
        description: '列工作目录里的文件和子目录，默认两层。适合先看清结构再决定读哪个。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            dir: { type: 'string', description: '相对工作目录的子目录，默认整个工作目录。' },
            depth: { type: 'integer', description: '列几层，默认 2，最多 4。' },
          },
        },
      },
      {
        name: 'search_files',
        description: '在工作目录里按内容正则搜索文本文件，返回「路径:行号: 内容」。可选 glob 过滤文件名，如 *.ts。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            pattern: { type: 'string', description: '正则表达式，不区分大小写。' },
            path: { type: 'string', description: '从哪个子目录开始搜，默认整个工作目录。' },
            glob: { type: 'string', description: '只搜匹配的文件名，如 *.ts 或 *.md。' },
            max_results: { type: 'integer', description: '最多返回多少条，默认 50，最多 200。' },
          },
          required: ['pattern'],
        },
      },
      {
        name: 'run_powershell',
        description: '在这个工作目录里跑一条 Windows PowerShell 命令，返回退出码与输出。适合看目录、数行数、跑脚本、查环境。不能读密钥文件。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            command: { type: 'string', description: '要执行的 PowerShell 命令。' },
            timeout_sec: { type: 'integer', description: `超时秒数，默认 ${CMD_DEFAULT_TIMEOUT}，最多 ${CMD_MAX_TIMEOUT}。` },
          },
          required: ['command'],
        },
      },
    ];
  }

  /** 执行一次工具调用；所有失败都变成 ok=false 的结果，不往外抛。 */
  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<WorkToolResult> {
    try {
      switch (name) {
        case 'read_file': return this.readFile(args);
        case 'write_file': return this.writeFile(args);
        case 'edit_file': return this.editFile(args);
        case 'list_dir': return this.listDir(args);
        case 'search_files': return this.searchFiles(args);
        case 'run_powershell': return await this.runPowershell(args, signal);
        default: return { text: `[工具错误] 没有 ${name} 这个工具。可用：read_file、write_file、edit_file、list_dir、search_files、run_powershell。`, ok: false };
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { text: `[工具错误] ${detail}`, ok: false };
    }
  }

  // ── 路径与安全 ──────────────────────────────────────────────────────────

  /**
   * 把用户给的路径解析成 cwd 内的绝对路径。会先解析软链接，再检查是否仍在 cwd 内，
   * 所以「工作目录里放一个指向 C:\\ 的软链接」也越不出去。
   */
  private locate(target: string, mode: 'read' | 'write' | 'list' | 'search'): string {
    const text = stripQuotes(target);
    if (!text) throw new Error('路径不能为空。');
    if (text.includes('\0')) throw new Error('路径里有非法字符。');
    const raw = resolve(this.cwd, text);
    const real = this.realTarget(raw);
    if (!sameOrInside(this.cwd, raw) || !sameOrInside(this.cwd, real)) {
      throw new Error(`「${target}」在工作目录之外，线程只能操作 ${this.cwd} 里的东西。`);
    }
    const reason = this.denyReason(raw, real, mode);
    if (reason) throw new Error(reason);
    return real;
  }

  /** 对可能还不存在的路径求真实路径（已解析软链接）。 */
  private realTarget(abs: string): string {
    return realishPath(abs);
  }

  private denyReason(raw: string, real: string, mode: 'read' | 'write' | 'list' | 'search'): string | null {
    const candidates = [
      { path: raw, rel: relative(this.cwd, raw) },
      { path: real, rel: relative(this.cwd, real) },
    ];
    for (const candidate of candidates) {
      const lower = candidate.path.toLowerCase();
      for (const guard of this.protectedPaths) {
        if (sameOrInside(guard, candidate.path)) {
          return `「${candidate.rel || '工作目录'}」属于受保护的部署目录，线程不能${mode === 'write' ? '写' : '读'}。`;
        }
      }
      const parts = candidate.rel.split(/[\\/]/).filter(Boolean);
      for (const part of parts) {
        if (part === '.git' && mode !== 'read') return '不能改 .git 目录里的东西。';
        if (part === '.env.example') continue;
        for (const pattern of SECRET_FILE_PATTERNS) {
          if (pattern.test(part)) return `「${candidate.rel}」看起来是密钥或凭据文件，线程不能碰。`;
        }
      }
    }
    return null;
  }

  // ── 文件版本 ────────────────────────────────────────────────────────────

  private stamp(abs: string): { mtimeMs: number; size: number } {
    const info = statSync(abs);
    return { mtimeMs: info.mtimeMs, size: info.size };
  }

  /** expected_mtime 参数：ISO 时间或毫秒时间戳；没给返回 null，给了但不合法返回 'bad'。 */
  private expectedMtime(value: unknown): number | null | 'bad' {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) return ms;
    }
    return 'bad';
  }

  /** 目标文件在上次读过之后是否被别处改过；返回一句给人看的原因。 */
  private staleReason(abs: string, expected: number | null): string | null {
    if (!existsSync(abs)) return null;
    const current = this.stamp(abs);
    if (expected !== null && Math.abs(current.mtimeMs - expected) > 1) {
      return `修改时间不是你期望的那个（现在是 ${new Date(current.mtimeMs).toISOString()}）`;
    }
    const prior = this.seen.get(abs);
    if (prior && (prior.mtimeMs !== current.mtimeMs || prior.size !== current.size)) {
      return `上次读过之后被别处改过（读到 ${prior.size} 字节 / ${new Date(prior.mtimeMs).toISOString()}，`
        + `现在是 ${current.size} 字节 / ${new Date(current.mtimeMs).toISOString()}）`;
    }
    return null;
  }

  // ── 工具实现 ────────────────────────────────────────────────────────────

  private readFile(args: Record<string, unknown>): WorkToolResult {
    const rel = typeof args.path === 'string' ? args.path : '';
    const abs = this.locate(rel, 'read');
    if (!existsSync(abs)) return { text: `[工具错误] 没有这个文件：${rel}`, ok: false };
    if (statSync(abs).isDirectory()) return { text: `[工具错误] ${rel} 是文件夹，用 list_dir 看它。`, ok: false };
    const before = this.stamp(abs);
    const size = before.size;
    const truncated = size > this.maxReadBytes;
    let bytes: Buffer;
    if (truncated) {
      // 大文件只读开头，不把整份文件读进内存。
      const handle = openSync(abs, 'r');
      try {
        const buffer = Buffer.alloc(this.maxReadBytes);
        const read = readSync(handle, buffer, 0, this.maxReadBytes, 0);
        bytes = buffer.subarray(0, read);
      } finally {
        closeSync(handle);
      }
    } else {
      bytes = readFileSync(abs);
    }
    if (looksBinary(bytes)) return { text: `[工具错误] ${rel} 看起来是二进制文件，读不了。`, ok: false };
    const text = bytes.toString('utf8');
    const lines = text.split('\n');
    const total = lines.length;
    const offset = Math.max(1, Math.floor(Number(args.offset) || 1));
    const limit = Math.min(READ_MAX_LINES, Math.max(1, Math.floor(Number(args.limit) || READ_DEFAULT_LINES)));
    const start = Math.min(offset, total);
    const end = Math.min(total, start + limit - 1);
    const body = lines.slice(start - 1, end).map((line, index) => {
      const number = String(start + index).padStart(5, ' ');
      return `${number} | ${line}`;
    }).join('\n');
    const head = `# ${rel}（第 ${start}-${end} 行，共 ${total} 行${truncated ? `，文件 ${(size / 1024).toFixed(1)} KB，只读了前 ${(this.maxReadBytes / 1024).toFixed(0)} KB` : ''}）`;
    const tail = end < total
      ? `\n…还有 ${total - end} 行，用 offset=${end + 1} 继续读。`
      : truncated ? '\n…文件比这更大，剩下的部分用 run_powershell 分段看。' : '';
    this.seen.set(abs, before);
    return {
      text: clip(`${head}\n${body}${tail}`, this.maxOutputChars),
      ok: true,
      read: relative(this.cwd, abs).split(sep).join('/'),
    };
  }

  private writeFile(args: Record<string, unknown>): WorkToolResult {
    const rel = typeof args.path === 'string' ? args.path : '';
    const content = typeof args.content === 'string' ? args.content : '';
    const abs = this.locate(rel, 'write');
    if (existsSync(abs) && statSync(abs).isDirectory()) return { text: `[工具错误] ${rel} 是文件夹，不能当文件写。`, ok: false };
    const expected = this.expectedMtime(args.expected_mtime);
    if (expected === 'bad') return { text: '[工具错误] expected_mtime 不是合法时间（给 ISO 时间或毫秒时间戳）。', ok: false };
    if (existsSync(abs)) {
      // 已经存在的文件必须先读过：没有基线就没法判断有没有被别人改过。
      if (!this.seen.has(abs)) {
        return {
          text: `[工具错误] ${rel} 已经存在，但线程还没读过它；先用 read_file 看一遍，确认不会盖掉别处的改动再写。`,
          ok: false,
        };
      }
      const stale = this.staleReason(abs, expected);
      if (stale) return { text: `[工具错误] ${rel} 已被别处改动：${stale}。请重新 read_file 再写。`, ok: false };
    } else if (expected !== null) {
      return { text: `[工具错误] ${rel} 现在不存在，expected_mtime 对不上。`, ok: false };
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    this.seen.set(abs, this.stamp(abs));
    return {
      text: `已写入 ${rel}（${Buffer.byteLength(content, 'utf8')} 字节）。`,
      ok: true,
      changed: { path: relative(this.cwd, abs).split(sep).join('/'), action: 'write' },
    };
  }

  private editFile(args: Record<string, unknown>): WorkToolResult {
    const rel = typeof args.path === 'string' ? args.path : '';
    const oldText = typeof args.old_string === 'string' ? args.old_string : '';
    const newText = typeof args.new_string === 'string' ? args.new_string : '';
    const replaceAll = args.replace_all === true;
    if (!oldText) return { text: '[工具错误] old_string 不能为空。', ok: false };
    const abs = this.locate(rel, 'write');
    if (!existsSync(abs)) return { text: `[工具错误] 没有这个文件：${rel}`, ok: false };
    const expected = this.expectedMtime(args.expected_mtime);
    if (expected === 'bad') return { text: '[工具错误] expected_mtime 不是合法时间（给 ISO 时间或毫秒时间戳）。', ok: false };
    const stale = this.staleReason(abs, expected);
    if (stale) return { text: `[工具错误] ${rel} 已被别处改动：${stale}。请重新 read_file 再改。`, ok: false };
    const previous = readFileSync(abs, 'utf8');
    const count = previous.split(oldText).length - 1;
    if (count === 0) return { text: `[工具错误] ${rel} 里找不到 old_string，先用 read_file 确认原文。`, ok: false };
    if (count > 1 && !replaceAll) {
      return { text: `[工具错误] old_string 在 ${rel} 里出现了 ${count} 次。多带几行上下文让它唯一，或加 replace_all=true。`, ok: false };
    }
    const next = replaceAll ? previous.split(oldText).join(newText) : previous.replace(oldText, () => newText);
    writeFileSync(abs, next, 'utf8');
    this.seen.set(abs, this.stamp(abs));
    return {
      text: `已改 ${rel}（替换 ${replaceAll ? count : 1} 处）。`,
      ok: true,
      changed: { path: relative(this.cwd, abs).split(sep).join('/'), action: 'edit' },
    };
  }

  private listDir(args: Record<string, unknown>): WorkToolResult {
    const dir = typeof args.dir === 'string' ? args.dir : '';
    const abs = this.locate(dir || '.', 'list');
    if (!existsSync(abs)) return { text: `[工具错误] 没有这个目录：${dir || '.'}`, ok: false };
    if (!statSync(abs).isDirectory()) return { text: `[工具错误] ${dir} 是文件，不是目录。`, ok: false };
    const depth = Math.min(4, Math.max(1, Math.floor(Number(args.depth) || 2)));
    const lines: string[] = [];
    let count = 0;
    const walk = (current: string, level: number, prefix: string): void => {
      if (count >= LIST_LIMIT) return;
      let items: string[];
      try {
        items = readdirSync(current).sort((a, b) => a.localeCompare(b));
      } catch {
        lines.push(`${prefix}（读不了）`);
        return;
      }
      for (const name of items) {
        if (count >= LIST_LIMIT) return;
        if (name === 'node_modules' || name === '.git') {
          lines.push(`${prefix}${name}/（已跳过）`);
          continue;
        }
        const full = join(current, name);
        let info;
        try {
          info = lstatSync(full);
        } catch {
          continue;
        }
        if (info.isDirectory()) {
          lines.push(`${prefix}${name}/`);
          count++;
          if (level < depth) walk(full, level + 1, `${prefix}  `);
        } else {
          lines.push(`${prefix}${name}  ${(info.size / 1024).toFixed(1)} KB`);
          count++;
        }
      }
    };
    walk(abs, 1, '');
    const head = `${relative(this.cwd, abs) || '.'}/`;
    const tail = count >= LIST_LIMIT ? `\n…已列到上限 ${LIST_LIMIT} 项。` : '';
    return { text: clip(`${head}\n${lines.join('\n') || '（空目录）'}${tail}`, this.maxOutputChars), ok: true };
  }

  private searchFiles(args: Record<string, unknown>): WorkToolResult {
    const pattern = typeof args.pattern === 'string' ? args.pattern : '';
    if (!pattern) return { text: '[工具错误] pattern 不能为空。', ok: false };
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, 'i');
    } catch (error) {
      return { text: `[工具错误] 正则写错了：${error instanceof Error ? error.message : String(error)}`, ok: false };
    }
    const start = this.locate(typeof args.path === 'string' && args.path.trim() ? args.path : '.', 'search');
    const glob = typeof args.glob === 'string' ? args.glob.trim() : '';
    const limit = Math.min(200, Math.max(1, Math.floor(Number(args.max_results) || SEARCH_LIMIT)));
    const globRe = glob ? new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/\\\\]*').replace(/\?/g, '.')}$`, 'i') : null;
    const hits: string[] = [];
    let scanned = 0;
    const walk = (dir: string): void => {
      if (hits.length >= limit || scanned >= SEARCH_SCAN_FILES) return;
      let items: string[];
      try {
        items = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of items) {
        if (hits.length >= limit || scanned >= SEARCH_SCAN_FILES) return;
        if (name === 'node_modules' || name === '.git') continue;
        const full = join(dir, name);
        let info;
        try {
          info = lstatSync(full);
        } catch {
          continue;
        }
        if (info.isDirectory()) {
          walk(full);
          continue;
        }
        if (!info.isFile() || info.size > SEARCH_FILE_BYTES) continue;
        if (globRe && !globRe.test(name)) continue;
        scanned++;
        let text: string;
        try {
          const bytes = readFileSync(full);
          if (looksBinary(bytes)) continue;
          text = bytes.toString('utf8');
        } catch {
          continue;
        }
        const rel = relative(this.cwd, full).split(sep).join('/');
        const lines = text.split('\n');
        for (let index = 0; index < lines.length; index++) {
          if (regex.test(lines[index])) {
            hits.push(`${rel}:${index + 1}: ${lines[index].trim().slice(0, 200)}`);
            if (hits.length >= limit) return;
          }
        }
      }
    };
    walk(start);
    if (hits.length === 0) return { text: `没有找到匹配「${pattern}」的内容（扫了 ${scanned} 个文件）。`, ok: true };
    const tail = hits.length >= limit ? `\n…到上限 ${limit} 条，缩小范围再搜。` : '';
    return { text: clip(`匹配「${pattern}」的 ${hits.length} 处：\n${hits.join('\n')}${tail}`, this.maxOutputChars), ok: true };
  }

  private async runPowershell(args: Record<string, unknown>, signal?: AbortSignal): Promise<WorkToolResult> {
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command) return { text: '[工具错误] command 不能为空。', ok: false };
    for (const pattern of SECRET_COMMAND_PATTERNS) {
      if (pattern.test(command)) {
        return { text: '[工具错误] 这条命令在翻密钥/凭据文件，线程不能执行。', ok: false };
      }
    }
    const timeoutSec = Math.min(CMD_MAX_TIMEOUT, Math.max(1, Math.floor(Number(args.timeout_sec) || this.commandTimeoutSec)));
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (SECRET_ENV_NAME.test(key)) continue;
      if (value !== undefined) env[key] = value;
    }
    const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
    return await new Promise<WorkToolResult>((done) => {
      if (signal?.aborted) {
        done({ text: '[工具错误] 已取消，命令没有执行。', ok: false });
        return;
      }
      let settled = false;
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let child: ReturnType<typeof spawn> | null = null;
      const timer = setTimeout(() => {
        timedOut = true;
        child?.kill();
      }, timeoutSec * 1000);
      const onAbort = () => {
        child?.kill();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const finish = (code: number | null, error?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (timedOut) {
          done({ text: `[工具错误] 命令超时（${timeoutSec} 秒），已结束。`, ok: false });
          return;
        }
        if (error) {
          done({ text: `[工具错误] 命令没跑起来：${error}`, ok: false });
          return;
        }
        const body = [
          `退出码 ${code ?? '?'}`,
          stdout.trim() ? `--- 输出 ---\n${clip(stdout, CMD_OUTPUT_CHARS)}` : '',
          stderr.trim() ? `--- 错误输出 ---\n${clip(stderr, CMD_OUTPUT_CHARS)}` : '',
        ].filter(Boolean).join('\n');
        done({ text: clip(body, this.maxOutputChars), ok: code === 0 });
      };
      try {
        child = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command], {
          cwd: this.cwd,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish(null, error instanceof Error ? error.message : String(error));
        return;
      }
      child.stdout?.on('data', (chunk: Buffer) => { if (stdout.length < CMD_OUTPUT_CHARS * 2) stdout += chunk.toString('utf8'); });
      child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < CMD_OUTPUT_CHARS * 2) stderr += chunk.toString('utf8'); });
      child.on('error', (error) => finish(null, error.message));
      child.on('close', (code) => finish(code));
    });
  }
}
