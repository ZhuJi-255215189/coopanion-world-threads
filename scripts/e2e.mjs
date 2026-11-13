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
      let output;
      if (Array.isArray(parsed.tools) && parsed.tools.length > 0 && !toolOutput) {
        // work 档第一次请求：按任务内容决定调哪个工具。
        let name = 'read_file';
        let args = { path: 'sample.txt' };
        if (userText.includes('.env')) {
          name = 'read_file';
          args = { path: '.env' };
        } else if (userText.includes('列目录')) {
          name = 'list_dir';
          args = {};
        } else if (userText.includes('命令')) {
          name = 'run_powershell';
          args = { command: 'Write-Output "from-shell"' };
        }
        output = [{ type: 'function_call', call_id: `call_${requests.length}`, name, arguments: JSON.stringify(args) }];
      } else if (toolOutput) {
        output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `工具返回：${toolOutput.output}` }] }];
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

function worldFor(endpoint, dataDir) {
  const def = plugin;
  const cfg = { ...def.defaults(), enabled: true, maxThreads: 4, reserveIdle: 1, endpoint, model: 'fake', apiKeyEnv: 'THREADS_TEST_KEY', timeoutSec: 20 };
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

// 面板降级
const panel = workWorld.webUi('zh');
const downgraded = await panel.invoke('live', 'downgrade', [workThread.id]);
check('面板能把 work 线程降级为 think', downgraded.ok === true
  && downgraded.snapshot.threads.find((t) => t.id === workThread.id)?.profile === 'think', JSON.stringify(downgraded));

await workWorld.stop();
server.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
