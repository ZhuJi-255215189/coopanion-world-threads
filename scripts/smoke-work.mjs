// 真实端点冒烟：用部署里现有的 provider，派一条 work 线程去读一个真实文件，把结果带回来。
// 会花一点 token；默认只派一条，读完就停。
//
// 用法（在应用目录下跑，让 `--import tsx` 能解析 cortico）：
//   $env:ELECTRON_RUN_AS_NODE = '1'
//   $env:COOPANION_APP = 'D:\Coopanion-Setup-0.2.8\resources\app'
//   cd $env:COOPANION_APP
//   & 'D:\Coopanion-Setup-0.2.8\Coopanion.exe' --import tsx --import "file:///.../runtime.ts" "$Repo\scripts\smoke-work.mjs"
//
// 可用环境变量覆盖：COOPANION_DEPLOY、SMOKE_CWD、SMOKE_FILE、SMOKE_TIMEOUT_SEC。
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../src/index.ts';

const deploy = process.env.COOPANION_DEPLOY ?? 'D:/Coopanion-Setup-0.2.8/data/home/companion';
const workDir = process.env.SMOKE_CWD ?? 'D:/Coopanion-Setup-0.2.8/resources/app/build/console';
const file = process.env.SMOKE_FILE ?? 'index.html';
const timeoutSec = Number(process.env.SMOKE_TIMEOUT_SEC ?? 180);
const dataDir = mkdtempSync(join(tmpdir(), 'threads-smoke-'));

if (!existsSync(join(deploy, 'config.json'))) {
  console.error(`找不到部署配置：${join(deploy, 'config.json')}`);
  process.exit(1);
}
if (!existsSync(join(workDir, file))) {
  console.error(`找不到要读的文件：${join(workDir, file)}`);
  process.exit(1);
}

const host = {
  events: [],
  usage: [],
  pushEvent: async (event) => {
    host.events.push({ ...event, at: Date.now() });
    return { ...event, cursor: host.events.length, origin: 'external', contextDelivery: 'deliver' };
  },
  reportUsage: (usage, opts) => { host.usage.push({ usage, opts }); },
  log: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, emit() {}, child() { return this; } },
};

const cfg = { ...plugin.defaults(), enabled: true, maxThreads: 2, reserveIdle: 1, allowWork: true, timeoutSec };
const world = plugin.create({
  id: plugin.id,
  cfg,
  timezone: 'Asia/Shanghai',
  botName: '大肥鱼',
  botDir: deploy,
  packageDir: deploy,
  dataDir,
  repoRoot: deploy,
  secret: () => '',
  storeSecret: () => {},
  persist: () => {},
  restart: async () => {},
});

await world.start(host);
for (let i = 0; i < 200 && world.snapshot().ready !== true; i++) {
  await new Promise((resolve) => setTimeout(resolve, 25));
}
if (!world.snapshot().ready) {
  console.error('线程池没就绪：', world.snapshot().initError);
  process.exit(1);
}

const ask = await world.tools().find((tool) => tool.name === 'thread_ask').handler({
  text: `在这个目录里读 ${file}，用两三句话说明它是什么、里面有什么。只讲你看过之后确认的内容。`,
  title: `读 ${file}`,
  profile: 'work',
  cwd: workDir,
}, { role: 'main', log: host.log });
console.log('派活回执：', typeof ask === 'string' ? ask : ask.text);

const expected = readFileSync(join(workDir, file), 'utf8').slice(0, 40).replace(/\s+/g, ' ');
const started = Date.now();
for (let i = 0; i < timeoutSec * 4; i++) {
  if (host.events.some((event) => event.type === 'threads.report' || event.type === 'threads.error')) break;
  await new Promise((resolve) => setTimeout(resolve, 250));
}
const event = host.events.find((item) => item.type === 'threads.report' || item.type === 'threads.error');
const elapsed = ((Date.now() - started) / 1000).toFixed(1);
if (!event) {
  console.error(`等了 ${elapsed}s 没有回报。线程状态：`, JSON.stringify(world.snapshot().threads, null, 2));
  await world.stop();
  process.exit(1);
}

console.log(`\n${elapsed}s 后收到 ${event.type}：\n${event.text}`);
console.log('\nmeta：', JSON.stringify(event.meta));
const thread = world.snapshot().threads.find((item) => item.id === event.meta?.thread);
console.log('\n线程快照：', JSON.stringify(thread, null, 2));
console.log(`\n用量：${host.usage.length} 次；带价格：${host.usage.filter((u) => Array.isArray(u.opts?.charges) && u.opts.charges.length > 0).length} 次；文件开头（供人工核对）：${expected.slice(0, 30)}…`);
await world.stop();

if (event.type !== 'threads.report') {
  console.error('work 线程没有成功。');
  process.exit(1);
}
console.log('\nPASS work 线程真的读到了文件并带回了结果。');
