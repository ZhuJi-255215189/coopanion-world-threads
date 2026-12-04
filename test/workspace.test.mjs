import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceTools } from '../src/workspace.ts';

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'threads-ws-'));
  const cwd = join(root, 'work');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'note.md'), '# 标题\n第一行\n第二行\n', 'utf8');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'index.ts'), 'export const answer = 42;\n', 'utf8');
  writeFileSync(join(cwd, 'dup.txt'), 'a\na\n', 'utf8');
  writeFileSync(join(cwd, '.env'), 'SECRET=1\n', 'utf8');
  writeFileSync(join(cwd, 'id_rsa'), '-----BEGIN PRIVATE KEY-----\n', 'utf8');
  const outside = join(root, 'outside.txt');
  writeFileSync(outside, '外部文件\n', 'utf8');
  return { root, cwd, outside };
}

const call = (tools, name, args) => tools.call(name, args);

test('read_file 按行返回，支持 offset/limit', async () => {
  const { cwd } = sandbox();
  const tools = new WorkspaceTools({ cwd });
  const all = await call(tools, 'read_file', { path: 'note.md' });
  assert.equal(all.ok, true);
  assert.match(all.text, /第一行/);
  assert.match(all.text, /第二行/);
  assert.match(all.text, /共 4 行/);

  const part = await call(tools, 'read_file', { path: 'note.md', offset: 2, limit: 1 });
  assert.equal(part.ok, true);
  assert.match(part.text, /第 2-2 行/);
  assert.match(part.text, /第一行/);
  assert.doesNotMatch(part.text, /第二行/);
});

test('write_file / edit_file 能落盘，且不会误替换多处', async () => {
  const { cwd } = sandbox();
  const tools = new WorkspaceTools({ cwd });
  const written = await call(tools, 'write_file', { path: 'new/out.txt', content: '你好' });
  assert.equal(written.ok, true);
  assert.equal(readFileSync(join(cwd, 'new', 'out.txt'), 'utf8'), '你好');

  const edited = await call(tools, 'edit_file', { path: 'new/out.txt', old_string: '你好', new_string: '你好，线程' });
  assert.equal(edited.ok, true);
  assert.equal(readFileSync(join(cwd, 'new', 'out.txt'), 'utf8'), '你好，线程');

  const ambiguous = await call(tools, 'edit_file', { path: 'dup.txt', old_string: 'a', new_string: 'b' });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.text, /出现了 2 次/);

  const replaced = await call(tools, 'edit_file', { path: 'dup.txt', old_string: 'a', new_string: 'b', replace_all: true });
  assert.equal(replaced.ok, true);
  assert.equal(readFileSync(join(cwd, 'dup.txt'), 'utf8'), 'b\nb\n');
});

test('路径越界一律拒绝（相对、绝对、软链接）', async () => {
  const { cwd, outside } = sandbox();
  const tools = new WorkspaceTools({ cwd });

  const up = await call(tools, 'read_file', { path: '../outside.txt' });
  assert.equal(up.ok, false);
  assert.match(up.text, /工作目录之外/);

  const absolute = await call(tools, 'read_file', { path: outside });
  assert.equal(absolute.ok, false);
  assert.match(absolute.text, /工作目录之外/);

  try {
    symlinkSync(outside, join(cwd, 'link.txt'));
    const link = await call(tools, 'read_file', { path: 'link.txt' });
    assert.equal(link.ok, false);
    assert.match(link.text, /工作目录之外/);
  } catch {
    // Windows 上普通用户可能没有创建软链接的权限，跳过这条即可。
  }
});

test('密钥文件与受保护路径拒绝读写', async () => {
  const { cwd } = sandbox();
  const tools = new WorkspaceTools({ cwd, protectedPaths: [join(cwd, 'protected')] });
  mkdirSync(join(cwd, 'protected'), { recursive: true });
  writeFileSync(join(cwd, 'protected', 'x.txt'), 'x', 'utf8');

  for (const path of ['.env', 'id_rsa', 'secret.txt']) {
    const result = await call(tools, 'read_file', { path });
    assert.equal(result.ok, false, path);
    assert.match(result.text, /密钥|凭据|受保护/, path);
  }
  const guarded = await call(tools, 'read_file', { path: 'protected/x.txt' });
  assert.equal(guarded.ok, false);
  assert.match(guarded.text, /受保护/);

  const write = await call(tools, 'write_file', { path: '.env', content: 'x' });
  assert.equal(write.ok, false);
});

test('list_dir 与 search_files 能看清结构', async () => {
  const { cwd } = sandbox();
  const tools = new WorkspaceTools({ cwd });
  const listed = await call(tools, 'list_dir', {});
  assert.equal(listed.ok, true);
  assert.match(listed.text, /note\.md/);
  assert.match(listed.text, /src\//);
  assert.match(listed.text, /index\.ts/);

  const found = await call(tools, 'search_files', { pattern: 'answer = 42' });
  assert.equal(found.ok, true);
  assert.match(found.text, /src\/index\.ts:\d+/);

  const globbed = await call(tools, 'search_files', { pattern: 'export', glob: '*.ts' });
  assert.equal(globbed.ok, true);
  assert.match(globbed.text, /index\.ts/);
});

test('run_powershell 在 cwd 里跑，能拿到输出；拒绝翻 .env 的命令', async () => {
  const { cwd } = sandbox();
  const tools = new WorkspaceTools({ cwd, commandTimeoutSec: 20 });
  const result = await call(tools, 'run_powershell', { command: 'Write-Output "hello-thread"' });
  assert.equal(result.ok, true);
  assert.match(result.text, /hello-thread/);
  assert.match(result.text, /退出码 0/);

  const pwd = await call(tools, 'run_powershell', { command: '(Get-Location).Path' });
  assert.equal(pwd.ok, true);
  assert.match(pwd.text, /work/);

  const denied = await call(tools, 'run_powershell', { command: 'Get-Content .env' });
  assert.equal(denied.ok, false);
  assert.match(denied.text, /密钥/);
});

test('工作目录必须是存在的目录', () => {
  assert.throws(() => new WorkspaceTools({ cwd: join(tmpdir(), 'definitely-missing-thread-dir') }), /工作目录不存在/);
});

test('write_file 不会盖掉别处刚改过的文件', async () => {
  const { cwd } = sandbox();
  const tools = new WorkspaceTools({ cwd });

  // 已存在但没读过：没有基线，拒绝。
  const blind = await call(tools, 'write_file', { path: 'note.md', content: '覆盖' });
  assert.equal(blind.ok, false);
  assert.match(blind.text, /还没读过/);

  // 读过后允许写，并带回改过的文件。
  const read = await call(tools, 'read_file', { path: 'note.md' });
  assert.equal(read.ok, true);
  const ok = await call(tools, 'write_file', { path: 'note.md', content: '线程写的' });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.changed, { path: 'note.md', action: 'write' });

  // 读 → 别处改了 → 再写必须拒绝，要求重读。
  await call(tools, 'read_file', { path: 'note.md' });
  writeFileSync(join(cwd, 'note.md'), '别处改的，更长一些', 'utf8');
  const stale = await call(tools, 'write_file', { path: 'note.md', content: '又盖' });
  assert.equal(stale.ok, false);
  assert.match(stale.text, /已被别处改动/);
  assert.match(stale.text, /重新 read_file/);
});

test('expected_mtime 对不上时拒绝写', async () => {
  const { cwd } = sandbox();
  const tools = new WorkspaceTools({ cwd });
  await call(tools, 'read_file', { path: 'note.md' });
  const mtime = statSync(join(cwd, 'note.md')).mtimeMs;
  const good = await call(tools, 'write_file', { path: 'note.md', content: 'a', expected_mtime: mtime });
  assert.equal(good.ok, true);
  await call(tools, 'read_file', { path: 'note.md' });
  const bad = await call(tools, 'write_file', { path: 'note.md', content: 'b', expected_mtime: mtime - 10_000 });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /修改时间不是你期望的/);
});

test('edit_file 在文件被别处改过后拒绝', async () => {
  const { cwd } = sandbox();
  const tools = new WorkspaceTools({ cwd });
  await call(tools, 'read_file', { path: 'note.md' });
  writeFileSync(join(cwd, 'note.md'), '# 标题\n第一行\n第二行\n别处加的\n', 'utf8');
  const edited = await call(tools, 'edit_file', { path: 'note.md', old_string: '第一行', new_string: '改过' });
  assert.equal(edited.ok, false);
  assert.match(edited.text, /已被别处改动/);
});
