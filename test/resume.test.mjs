import test from 'node:test';
import assert from 'node:assert/strict';
import { composeResumeTask, resumeIntro } from '../src/resume.ts';

const resume = {
  task: '原任务：'.repeat(1200),
  title: '整理 BIOS 导航',
  profile: 'work',
  cwd: 'D:/work',
  steps: 7,
  toolCalls: 9,
  stepExtensions: 0,
  changed: [{ path: 'notes/a.md', action: 'write' }],
  read: ['notes/a.md', 'notes/b.md'],
  recentTools: [{ name: 'read_file', ok: true }],
  lastReply: '',
  partial: '已经读到第一部分',
};

const progressLines = [
  '进度：已用 7 步 / 9 次工具调用',
  '已读文件：notes/a.md、notes/b.md',
  '已改文件：notes/a.md（写入）',
  '最近工具：read_file✓',
  '中间结果：已经读到第一部分',
];

test('总长超过预算时，正文完整并说明上下文被压缩', () => {
  const baseText = 'B'.repeat(11_990);
  const text = composeResumeTask({ resumeFrom: 't2', resume, baseText, progressLines, maxLength: 12_000 });
  assert.ok(text.includes(`# 这次要做的\n${baseText}`), '正文必须完整');
  assert.ok(text.startsWith('（本次任务偏长，附带的上下文已按预算压缩。）'), text.slice(0, 60));
  assert.ok(text.length > 12_000, `应当超出预算，实际 ${text.length}`);
});

test('正文很长时也不截正文，只压缩上下文', () => {
  const baseText = 'B'.repeat(6_000);
  const text = composeResumeTask({ resumeFrom: 't2', resume, baseText, progressLines, maxLength: 12_000 });
  assert.ok(text.includes(`# 这次要做的\n${baseText}`), '正文必须完整');
  assert.ok(text.length >= 8_000, `拼接后应当仍有上下文，实际 ${text.length}`);
  assert.match(text, /# 原任务/);
});

test('接续提示包含原任务、进度与两条警示', () => {
  const text = composeResumeTask({
    resumeFrom: 't2',
    resume,
    baseText: '把剩下的做完',
    progressLines,
    maxLength: 12_000,
  });
  assert.match(text, /^这是接着 t2 没做完的活继续做/);
  assert.match(text, /先 read_file 重读一遍/);
  assert.match(text, /「中间结果」.*不一定可信/);
  assert.match(text, /# 原任务/);
  assert.match(text, /# 上次的进度/);
  assert.match(text, /# 这次要做的\n把剩下的做完$/);
  assert.equal(resumeIntro('t2').includes('已读不等于可确认可写'), true);
});

test('预算极小时用「没带进度」的前言，不再空指', () => {
  const text = composeResumeTask({
    resumeFrom: 't2',
    resume,
    baseText: '很短的任务',
    progressLines,
    maxLength: 260,
  });
  assert.ok(text.includes('# 这次要做的\n很短的任务'));
  assert.doesNotMatch(text, /# 原任务/);
  assert.doesNotMatch(text, /# 上次的进度/);
  assert.doesNotMatch(text, /先把上次的进度看清楚/);
  assert.match(text, /这次没带上上次的进度/);
  assert.match(text, /按新任务做/);
});
