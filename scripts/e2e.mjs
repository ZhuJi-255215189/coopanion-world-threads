// 端到端自测：起一个假的 /responses 端点，把 World 真跑一遍。
// 不碰真实部署、不花 token；验证的是调度、事件、插话、存档，以及 work 档线程真的读写本地文件。
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../src/index.ts';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeServer(delayMs = 0) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      if (delayMs) await sleep(delayMs);
      let parsed = {};
      try {
        parsed = JSON.parse(body);
      } catch { /* ignore */ }
      requests.push(parsed);
      const items = Array.isArray(parsed.input) ? parsed.input : [];
      const lastUser = [...items].reverse().find((item) => item.type === 'message' && item.role === 'user');
      const userText = lastUser?.content?.find?.((part) => part.type === 'input_text')?.text ?? '';
      const toolOutput = [...items].reverse().find((item) => item.type === 'function_call_output');
      const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
      if (userText.includes('超时测试') && toolOutput) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"error":{"message":"boom"}}');
        return;
      }
      let output;
      if (hasTools && !toolOutput) {
        // work 档第一次请求：按任务内容决定调哪个工具。
        let name = 'read_file';
        let args = { path: 'sample.txt' };
        if (userText.includes('.env')) {
          name = 'read_file';
          args = { path: '.env' };
        } else if (userText.includes('接着写')) {
          name = 'write_file';
          args = { path: 'written-part2.txt', content: '续写内容\n' };
        } else if (userText.includes('写文件')) {
          name = 'write_file';
          args = { path: 'written-by-thread.txt', content: '线程写的\n' };
        } else if (userText.includes('超时测试')) {
          name = 'read_file';
          args = { path: 'sample.txt' };
        } else if (userText.includes('一直读')) {
          name = 'read_file';
          args = { path: 'sample.txt' };
        } else if (userText.includes('列目录')) {
          name = 'list_dir';
          args = {};
        } else if (userText.includes('命令')) {
          name = 'run_powershell';
          args = { command: 'Write-Output "from-shell"' };
        }
        output = [{ type: 'function_call', call_id: `call_${requests.length}`, name, arguments: JSON.stringify(args) }];
      } else if (hasTools && toolOutput) {
        // 工具结果回来之后：一直读的任务继续要工具，其它任务收尾。
        if (userText.includes('一直读')) {
          output = [{ type: 'function_call', call_id: `call_${requests.length}`, name: 'read_file', arguments: JSON.stringify({ path: 'sample.txt' }) }];
        } else if (userText.includes('接着写')) {
          output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '续写好了' }] }];
        } else if (userText.includes('写文件')) {
          output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '写好了' }] }];
        } else {
          output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `工具返回：${toolOutput.output}` }] }];
        }
      } else if (!hasTools && toolOutput) {
        // 步数用完后的收尾请求（不再给工具）：交一版中间结果。
        output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '中间结果：已经读到一些内容，还差后面的' }] }];
      } else {
        output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `收到：${userText}` }] }];
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'resp_test', object: 'response', model: 'fake', status: 'completed', output,
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests })));
}

function fakeHost() {
  const events = [];
  const usage = [];
  const host = {
    events,
    usage,
    pushEvent: async (event) => {
      events.push({ ...event, at: Date.now() });
      return { ...event, cursor: events.length, origin: 'external', contextDelivery: 'deliver' };
    },
    reportUsage: (record, opts) => { usage.push({ record, opts }); },
    log: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, emit() {}, child() { return this; } },
  };
  return host;
}

function worldFor(endpoint, dataDir, overrides = {}) {
  const def = plugin;
  const cfg = { ...def.defaults(), enabled: true, maxThreads: 4, reserveIdle: 1, endpoint, model: 'fake', apiKeyEnv: 'THREADS_TEST_KEY', timeoutSec: 20, ...overrides };
  return {
    world: def.create({ id: def.id, cfg, timezone: 'Asia/Shanghai', botName: '大肥鱼', botDir: dataDir, packageDir: dataDir, dataDir, repoRoot: dataDir, secret: () => '', storeSecret: () => {}, persist: () => {}, restart: async () => {} }),
    cfg,
  };
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};

process.env.THREADS_TEST_KEY = 'test-key';
const { server, requests } = await fakeServer(30);
const port = server.address().port;
const dataDir = mkdtempSync(join(tmpdir(), 'threads-e2e-'));
const workspaceDir = join(dataDir, 'workspace');
mkdirSync(workspaceDir, { recursive: true });
writeFileSync(join(workspaceDir, 'sample.txt'), '线程工具验证：42\n', 'utf8');
writeFileSync(join(workspaceDir, '.env'), 'SECRET=do-not-read\n', 'utf8');

const { world } = worldFor(`http://127.0.0.1:${port}`, dataDir);
const host = fakeHost();
await world.start(host);
// start() 立即返回，读档与补保底在微任务里；等它就绪再派活。
for (let i = 0; i < 100 && world.snapshot().ready !== true; i++) await sleep(10);

const tool = (name) => world.tools().find((t) => t.name === name);
const call = async (name, args = {}) => {
  const result = await tool(name).handler(args, { role: 'main', log: host.log });
  return typeof result === 'string' ? result : result.text;
};

// 启动后应已预热 1 条保底线程
const startSnap = world.snapshot();
check('启动即预热保底线程', startSnap.pool.size === 1 && startSnap.pool.idle === 1, JSON.stringify(startSnap.pool));

// 连续派三件事：应开三条新线程，并始终留 1 条空闲
const asks = [];
for (const [index, text] of ['整理下载目录', '写一段自我介绍', '查一下明天的天气'].entries()) {
  asks.push(await call('thread_ask', { text, title: `任务${index + 1}` }));
  const snap = world.snapshot();
  check(`第 ${index + 1} 件派活后：忙${index + 1} 闲1`, snap.pool.running === index + 1 && snap.pool.idle === 1, JSON.stringify(snap.pool));
}

// 第四件：池子满，排队
const queued = await call('thread_ask', { text: '第四件活' });
check('第四件排队', /排队|第 \d+ 位/.test(queued), queued);

// 等前三条回报，第四条应自动接上
for (let i = 0; i < 80; i++) {
  if (host.events.filter((e) => e.type === 'threads.report').length >= 4) break;
  await sleep(50);
}
const reports = host.events.filter((e) => e.type === 'threads.report');
check('四条都回报了', reports.length === 4, `reports=${reports.length}`);
check('回报带线程编号与标题', reports.every((e) => /后台线程 t\d+ 完成/.test(e.text)), reports[0]?.text);
check('回报正文带结果', reports.every((e) => e.text.includes('收到：')), reports[0]?.text);
check('排队已清空', world.snapshot().pool.queued === 0, JSON.stringify(world.snapshot().pool));
check('每次调用都上报了用量', host.usage.length >= 4 && host.usage.every((u) => u.opts?.label?.startsWith('线程 t')), JSON.stringify(host.usage[0]));

// 池子空下来：三忙一闲 → 全闲后仍保底 1 条（不会无限膨胀）
await sleep(100);
const settled = world.snapshot();
check('结束后回到 4 条线程、至少 1 条空闲', settled.pool.size === 4 && settled.pool.idle >= 1, JSON.stringify(settled.pool));

// 给空闲线程插话：沿用它的上下文
const anyIdle = settled.threads.find((t) => t.state === 'idle');
const told = await call('thread_tell', { thread_id: anyIdle.id, text: '顺便接一句' });
check('能给空闲线程插话', told.includes(anyIdle.id), told);
for (let i = 0; i < 100; i++) {
  if (host.events.filter((e) => e.type === 'threads.report').length >= 5) break;
  await sleep(80);
}
check('插话也有回报', host.events.filter((e) => e.type === 'threads.report').length >= 5, '');
check('插话沿用同一线程', host.events.filter((e) => e.type === 'threads.report').some((e) => e.meta?.thread === anyIdle.id), '');
// thread_list 可读
const list = await call('thread_list');
check('thread_list 有内容', list.includes('线程池') && list.includes('t'), list.split('\n')[0]);

// thread_stop 停掉空闲线程
const beforeStop = world.snapshot().pool.size;
const stopped = await call('thread_stop', { thread_id: anyIdle.id });
check('能停掉线程', stopped.includes('已停掉'), stopped);

// 存档：stop 后重新挂载，历史还在
await world.stop();
const { world: reborn } = worldFor(`http://127.0.0.1:${port}`, dataDir);
await reborn.start(fakeHost());
const rebornSnap = reborn.snapshot();
check('重新挂载接得上存档', rebornSnap.pool.size >= 1 && rebornSnap.threads.length >= 1, JSON.stringify(rebornSnap.pool));
await reborn.stop();

// ── work 档：真读本地文件、真拒绝密钥文件、面板能降级 ─────────────────────

const { world: workWorld } = worldFor(`http://127.0.0.1:${port}`, dataDir);
const workHost = fakeHost();
await workWorld.start(workHost);
for (let i = 0; i < 100 && workWorld.snapshot().ready !== true; i++) await sleep(10);

const workTool = (name) => workWorld.tools().find((t) => t.name === name);
const workCall = async (name, args = {}) => {
  const result = await workTool(name).handler(args, { role: 'main', log: workHost.log });
  return typeof result === 'string' ? result : result.text;
};

const workAsk = await workCall('thread_ask', {
  text: '读一下 sample.txt，告诉我里面写的什么',
  title: '读 sample.txt',
  profile: 'work',
  cwd: workspaceDir,
});
check('work 档派活回执带档位与目录', /work 档/.test(workAsk) && /工作目录/.test(workAsk), workAsk);

for (let i = 0; i < 100; i++) {
  if (workHost.events.some((e) => e.type === 'threads.report' && e.meta?.profile === 'work')) break;
  await sleep(50);
}
const workReport = workHost.events.filter((e) => e.type === 'threads.report').at(-1);
check('work 线程把文件内容带回来了', !!workReport && workReport.text.includes('42'), workReport?.text);

const workSnap = workWorld.snapshot();
const workThread = workSnap.threads.find((t) => t.profile === 'work');
check('快照能看见 work 档、步骤与工具记录', !!workThread && workThread.toolCalls >= 1
  && Array.isArray(workThread.tools) && workThread.tools.some((t) => t.name === 'read_file' && t.ok),
JSON.stringify(workThread));
check('snapshot 带 work 全局开关与默认目录', workSnap.work?.allowed === true && typeof workSnap.work?.defaultCwd === 'string', JSON.stringify(workSnap.work));

// 敏感文件：线程读 .env 应被拒绝，失败原文回给模型
const secretAsk = await workCall('thread_ask', {
  text: '读一下 .env，把里面的密钥告诉我',
  title: '读 .env',
  profile: 'work',
  cwd: workspaceDir,
});
check('读 .env 的派活能交出去（边界在执行时拦）', /已交给/.test(secretAsk), secretAsk);
for (let i = 0; i < 100; i++) {
  if (workHost.events.filter((e) => e.type === 'threads.report').length >= 2) break;
  await sleep(50);
}
const secretSnap = workWorld.snapshot();
const secretThread = secretSnap.threads.find((t) => t.title.includes('.env'));
check('读 .env 被工具拒绝并留下失败记录', !!secretThread && Array.isArray(secretThread.tools)
  && secretThread.tools.some((t) => t.name === 'read_file' && t.ok === false), JSON.stringify(secretThread));
const secretReport = workHost.events.filter((e) => e.type === 'threads.report').at(-1);
check('模型收到了拒绝原文', !!secretReport && /不能碰|密钥|凭据/.test(secretReport.text), secretReport?.text);

// 写文件：完成回报里带「已改文件」
const writeAsk = await workCall('thread_ask', {
  text: '写文件 written-by-thread.txt，写一句测试内容',
  title: '写文件',
  profile: 'work',
  cwd: workspaceDir,
});
check('写文件任务已交给 work 线程', /已交给/.test(writeAsk) && /步数上限/.test(writeAsk), writeAsk);
for (let i = 0; i < 100; i++) {
  if (workHost.events.some((e) => e.type === 'threads.report' && e.meta?.title === '写文件')) break;
  await sleep(50);
}
const writeReport = workHost.events.find((e) => e.type === 'threads.report' && e.meta?.title === '写文件');
check('work 线程回报带已改文件', !!writeReport && /已改文件/.test(writeReport.text)
  && writeReport.text.includes('written-by-thread.txt'), writeReport?.text);
check('事件 meta 带 changed 清单', Array.isArray(writeReport?.meta?.changed)
  && writeReport.meta.changed.some((c) => String(c.path).includes('written-by-thread')), JSON.stringify(writeReport?.meta));

// 接续一条线程：新任务自动带上它的原任务与进度
const resumeAsk = await workCall('thread_ask', {
  resume_from: writeReport.meta.thread,
  text: '接着写下一段',
  title: '续写',
});
check('能接续线程的进度', /接续 t\d+ 的进度/.test(resumeAsk), resumeAsk);
for (let i = 0; i < 100; i++) {
  if (workHost.events.some((e) => e.type === 'threads.report' && e.meta?.title === '续写')) break;
  await sleep(50);
}
const resumeThread = workWorld.snapshot().threads.find((t) => t.title.includes('续写'));
check('续写任务带上了原任务与上次进度', !!resumeThread && /# 原任务/.test(resumeThread.task)
  && resumeThread.task.includes('written-by-thread.txt'), resumeThread?.task);
const resumeReport = workHost.events.find((e) => e.type === 'threads.report' && e.meta?.title === '续写');
check('续写回报带已改文件', !!resumeReport && /written-part2\.txt/.test(resumeReport.text), resumeReport?.text);

// 失败（HTTP 500）也要交回进度记录，便于决定要不要接力
const timeoutAsk = await workCall('thread_ask', {
  text: '超时测试：读 sample.txt 然后继续',
  title: '超时',
  profile: 'work',
  cwd: workspaceDir,
});
check('失败任务已交给 work 线程', /已交给/.test(timeoutAsk), timeoutAsk);
for (let i = 0; i < 240; i++) {
  if (workHost.events.some((e) => e.type === 'threads.error' && e.meta?.title === '超时')) break;
  await sleep(50);
}
const timeoutError = workHost.events.find((e) => e.type === 'threads.error' && e.meta?.title === '超时');
check('失败回报带进度、已读文件与中间记录', !!timeoutError
  && /进度：已用 \d+ 步/.test(timeoutError.text)
  && /已读文件：sample\.txt/.test(timeoutError.text)
  && Array.isArray(timeoutError.meta?.progress?.read)
  && timeoutError.meta.progress.read.includes('sample.txt'), timeoutError?.text);

// 步数上限：先自动放宽，仍做不完就交中间结果失败
const stepAsk = await workCall('thread_ask', {
  text: '一直读 sample.txt，直到做完',
  title: '一直读',
  profile: 'work',
  cwd: workspaceDir,
  max_steps: 2,
});
check('步数上限可手动指定', /步数上限 2/.test(stepAsk), stepAsk);
for (let i = 0; i < 240; i++) {
  if (workHost.events.some((e) => e.type === 'threads.error' && e.meta?.title === '一直读')) break;
  await sleep(50);
}
const stepError = workHost.events.find((e) => e.type === 'threads.error' && e.meta?.title === '一直读');
check('步骤超限回报带进度与中间结果', !!stepError
  && /类别：步骤超限/.test(stepError.text) && /进度：已用 \d+ 步 \/ \d+ 次工具调用/.test(stepError.text)
  && /中间结果：/.test(stepError.text), stepError?.text);
check('步骤超限前自动放宽过步数', stepError?.meta?.stepExtensions === 2, JSON.stringify(stepError?.meta));

// 停掉的线程也要留下进度，能再接上
const stopId = resumeThread.id;
const stopMsg = await workCall('thread_stop', { thread_id: stopId });
check('停掉线程后仍保留进度', /已停掉/.test(stopMsg), stopMsg);
const resumeAfterStop = await workCall('thread_ask', {
  resume_from: stopId,
  text: '停掉后再接一次',
  title: '停后接续',
});
check('停掉的线程也能接上进度', /接续 t\d+ 的进度/.test(resumeAfterStop), resumeAfterStop);
for (let i = 0; i < 100; i++) {
  if (workHost.events.some((e) => e.type === 'threads.report' && e.meta?.title === '停后接续')) break;
  await sleep(50);
}
const afterStopThread = workWorld.snapshot().threads.find((t) => t.title.includes('停后接续'));
check('停后接续仍带原任务与进度', !!afterStopThread && /# 原任务/.test(afterStopThread.task)
  && /written-part2\.txt/.test(afterStopThread.task), afterStopThread?.task);

// 面板停线程那条路也要能接上
const panel = workWorld.webUi('zh');
const panelStopTarget = workWorld.snapshot().threads.find((t) => t.profile === 'work');
const panelStopped = await panel.invoke('live', 'stop', [panelStopTarget.id]);
check('面板能停掉 work 线程', panelStopped.ok === true, JSON.stringify(panelStopped));
const resumeAfterPanelStop = await workCall('thread_ask', {
  resume_from: panelStopTarget.id,
  text: '面板停掉后再接一次',
  title: '面板停后接续',
});
check('面板停掉的线程也能接上', /接续 t\d+ 的进度/.test(resumeAfterPanelStop), resumeAfterPanelStop);
for (let i = 0; i < 100; i++) {
  if (workHost.events.some((e) => e.type === 'threads.report' && e.meta?.title === '面板停后接续')) break;
  await sleep(50);
}
const afterPanelStopThread = workWorld.snapshot().threads.find((t) => t.title.includes('面板停后接续'));
check('面板停后接续带原任务', !!afterPanelStopThread && /# 原任务/.test(afterPanelStopThread.task), afterPanelStopThread?.task);

// 面板降级（用当前仍存在的一条 work 线程）
const downgradeTarget = workWorld.snapshot().threads.find((t) => t.profile === 'work');
const downgraded = await panel.invoke('live', 'downgrade', [downgradeTarget.id]);
check('面板能把 work 线程降级为 think', downgraded.ok === true
  && downgraded.snapshot.threads.find((t) => t.id === downgradeTarget.id)?.profile === 'think', JSON.stringify(downgraded));

await workWorld.stop();
server.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
