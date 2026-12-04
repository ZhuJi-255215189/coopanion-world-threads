import test from 'node:test';
import assert from 'node:assert/strict';
import { Thread } from '../src/thread.ts';

function makeThread(handler, opts = {}) {
  const replies = [];
  const errors = [];
  let idleResolve;
  let idle = new Promise((resolve) => { idleResolve = resolve; });
  const thread = new Thread('t1', {
    complete: handler,
    onReply: (self, reply) => { replies.push(reply); },
    onError: (self, error) => { errors.push(error.message); },
    onIdle: () => idleResolve(),
    historyTurns: () => opts.historyTurns ?? 4,
  });
  return {
    thread,
    replies,
    errors,
    waitIdle: () => idle,
    resetIdle: () => { idle = new Promise((resolve) => { idleResolve = resolve; }); },
  };
}

test('干完活回到空闲，历史带上这一问一答', async () => {
  const h = makeThread(async () => '你好呀');
  h.thread.start('在吗');
  await h.waitIdle();
  assert.deepEqual(h.replies, ['你好呀']);
  assert.equal(h.thread.state, 'idle');
  assert.equal(h.thread.history.length, 2);
  assert.equal(h.thread.history[0].text, '在吗');
});

test('忙的时候插话不丢：这一轮答完接着答', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const h = makeThread(async () => {
    calls++;
    if (calls === 1) { await gate; return '第一句'; }
    return '第二句';
  });
  h.thread.start('帮我查一下');
  h.thread.tell('顺便说下天气');
  assert.equal(h.thread.pending, 1);
  release();
  await h.waitIdle();
  assert.deepEqual(h.replies, ['第一句', '第二句']);
  assert.equal(calls, 2);
});

test('失败会回调 onError，线程仍然回到空闲', async () => {
  const h = makeThread(async () => { throw new Error('网络断了'); });
  h.thread.start('试试');
  await h.waitIdle();
  assert.deepEqual(h.errors, ['网络断了']);
  assert.equal(h.thread.state, 'idle');
  assert.match(h.thread.lastError, /网络断了/);
});

test('dispose 之后不再回调', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = makeThread(async () => { await gate; return '晚了'; });
  h.thread.start('跑一半');
  h.thread.dispose();
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(h.replies, []);
  assert.equal(h.thread.isDisposed, true);
});

test('历史按轮数裁剪，且从一条 user 消息开始', async () => {
  const h = makeThread(async (messages) => `第${messages.length}条`, { historyTurns: 2 });
  h.thread.start('一');
  await h.waitIdle();
  h.resetIdle();
  h.thread.start('二');
  await h.waitIdle();
  h.resetIdle();
  h.thread.start('三');
  await h.waitIdle();
  assert.ok(h.thread.history.length <= 4);
  assert.equal(h.thread.history[0].role, 'user');
});

// ── work 档：工具循环 ──────────────────────────────────────────────────────

function makeWorkThread({ turn, callTool, tools = [{ name: 'read_file', description: '读文件', parameters: { type: 'object' } }], maxSteps = 4, historyTurns = 4 }) {
  const replies = [];
  const errors = [];
  const turns = [];
  const toolCalls = [];
  let idleResolve;
  let idle = new Promise((resolve) => { idleResolve = resolve; });
  const thread = new Thread('t1', {
    complete: async () => 'think 回复',
    turn: async (messages, specs) => {
      turns.push({ messages: JSON.parse(JSON.stringify(messages)), tools: specs.map((s) => s.name) });
      return turn(turns.length);
    },
    callTool: async (name, args) => {
      toolCalls.push({ name, args });
      return callTool(name, args);
    },
    toolSpecs: () => tools,
    maxSteps: () => maxSteps,
    onReply: (self, reply) => { replies.push(reply); },
    onError: (self, error) => { errors.push({ kind: error.kind, message: error.message, partial: error.partial }); },
    onIdle: () => idleResolve(),
    historyTurns: () => historyTurns,
  });
  return {
    thread, replies, errors, turns, toolCalls,
    waitIdle: () => idle,
    resetIdle: () => { idle = new Promise((resolve) => { idleResolve = resolve; }); },
  };
}

test('work 档：模型要工具 → 执行 → 结果回给模型 → 最终答复', async () => {
  const h = makeWorkThread({
    turn: (n) => n === 1
      ? { text: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }] }
      : { text: 'a.txt 里是 42', toolCalls: [] },
    callTool: async () => ({ text: '42', ok: true }),
  });
  h.thread.start('读一下 a.txt', undefined, { profile: 'work', cwd: 'C:/tmp/work' });
  await h.waitIdle();

  assert.deepEqual(h.replies, ['a.txt 里是 42']);
  assert.deepEqual(h.toolCalls, [{ name: 'read_file', args: { path: 'a.txt' } }]);
  assert.equal(h.thread.toolCalls, 1);
  assert.equal(h.thread.steps, 2);
  assert.equal(h.thread.recentTools[0].name, 'read_file');
  assert.equal(h.thread.recentTools[0].ok, true);
  // 工具交互不进历史，历史仍只有这一问一答。
  assert.deepEqual(h.thread.history.map((m) => m.role), ['user', 'assistant']);
  // 第二次请求带回了工具结果。
  assert.equal(h.turns[1].messages.at(-1).role, 'tool');
  assert.equal(h.turns[1].messages.at(-1).text, '42');
  assert.equal(h.turns[1].tools[0], 'read_file');
});

test('work 档：工具报错也回给模型，模型可以自己纠正', async () => {
  const h = makeWorkThread({
    turn: (n) => n === 1
      ? { text: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"../secret"}' }] }
      : { text: '那个文件不能读，我换个办法', toolCalls: [] },
    callTool: async () => ({ text: '[工具错误] 路径在工作目录之外', ok: false }),
  });
  h.thread.start('读 ../secret', undefined, { profile: 'work', cwd: 'C:/tmp/work' });
  await h.waitIdle();

  assert.deepEqual(h.replies, ['那个文件不能读，我换个办法']);
  assert.equal(h.thread.recentTools[0].ok, false);
  assert.match(h.turns[1].messages.at(-1).text, /工作目录之外/);
});

test('work 档：模型返回空 → 失败类别 empty', async () => {
  const h = makeWorkThread({
    turn: () => ({ text: '', toolCalls: [] }),
    callTool: async () => ({ text: 'x', ok: true }),
  });
  h.thread.start('随便干点', undefined, { profile: 'work', cwd: 'C:/tmp/work' });
  await h.waitIdle();
  assert.deepEqual(h.replies, []);
  assert.equal(h.errors[0].kind, 'empty');
});

test('work 档：步数用尽且没有进展 → 先交中间结果再失败', async () => {
  const h = makeWorkThread({
    maxSteps: 2,
    turn: (n) => n <= 2
      ? { text: '', toolCalls: [{ id: `c${n}`, name: 'read_file', arguments: '{}' }] }
      // 收尾调用：不带工具，要它把已知的东西交出来。
      : { text: '读到 A，还差 B', toolCalls: [] },
    callTool: async () => ({ text: '[工具错误] 读不到', ok: false }),
  });
  h.thread.start('一直读', undefined, { profile: 'work', cwd: 'C:/tmp/work' });
  await h.waitIdle();
  assert.equal(h.errors[0].kind, 'steps');
  assert.match(h.errors[0].message, /超过 2 步/);
  assert.match(h.errors[0].message, /已用 2 步 \/ 2 次工具调用/);
  assert.equal(h.errors[0].partial, '读到 A，还差 B');
  assert.equal(h.turns[2].tools.length, 0, '收尾调用不应再给工具');
});

test('work 档：有进展时步数自动放宽，不会半路作废', async () => {
  const h = makeWorkThread({
    maxSteps: 2,
    turn: (n) => n <= 3
      ? { text: '', toolCalls: [{ id: `c${n}`, name: 'write_file', arguments: '{}' }] }
      : { text: '写完了', toolCalls: [] },
    callTool: async () => ({ text: 'ok', ok: true, changed: { path: 'a.md', action: 'write' } }),
  });
  h.thread.start('写文件', undefined, { profile: 'work', cwd: 'C:/tmp/work' });
  await h.waitIdle();
  assert.deepEqual(h.replies, ['写完了']);
  assert.equal(h.thread.stepExtensions, 1);
  assert.ok(h.thread.stepLimit > 2);
  assert.equal(h.thread.changedFiles.length, 3);
  assert.equal(h.thread.snapshot().changed.length, 3);
});

test('work 档：进度记录带已读、已改与中间结果', async () => {
  const h = makeWorkThread({
    turn: (n) => n === 1
      ? {
          text: '',
          toolCalls: [
            { id: 'c1', name: 'read_file', arguments: '{"path":"a.md"}' },
            { id: 'c2', name: 'write_file', arguments: '{"path":"b.md"}' },
          ],
        }
      : { text: '', toolCalls: [] },
    callTool: async (name) => name === 'read_file'
      ? { text: '内容', ok: true, read: 'a.md' }
      : { text: '写好', ok: true, changed: { path: 'b.md', action: 'write' } },
  });
  h.thread.start('读并写', undefined, { profile: 'work', cwd: 'C:/tmp/work' });
  await h.waitIdle();

  const progress = h.thread.progress('中间结果');
  assert.deepEqual(progress.read, ['a.md']);
  assert.deepEqual(progress.changed, [{ path: 'b.md', action: 'write' }]);
  assert.equal(progress.steps, 2);
  assert.equal(progress.toolCalls, 2);
  assert.equal(progress.partial, '中间结果');
  assert.equal(progress.profile, 'work');
  assert.deepEqual(h.thread.snapshot().readFiles, ['a.md']);
});

test('work 档：面板降级后，下一步不再给工具，模型只能总结', async () => {
  let h;
  h = makeWorkThread({
    turn: (n) => n === 1
      ? { text: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{}' }] }
      : { text: '我先把已经看到的说说', toolCalls: [] },
    callTool: async () => {
      h.thread.downgrade();
      return { text: '已经读到的内容', ok: true };
    },
  });
  h.thread.start('读个大文件', undefined, { profile: 'work', cwd: 'C:/tmp/work' });
  await h.waitIdle();
  assert.deepEqual(h.replies, ['我先把已经看到的说说']);
  assert.equal(h.turns[1].tools.length, 0, '降级后第二次调用不应再带工具');
  assert.equal(h.thread.profile, 'think');
});

