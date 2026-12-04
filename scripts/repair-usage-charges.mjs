// 一次性修复：给 World 自报的用量记录补上价格快照（charges），让用量页不再把
// 「线程」「思维链」这些分组显示成「未知」。
//
// 只动 `role` 以 `worlds.` 开头、没有 attempt（不是主循环请求）、且没有 charges 的记录；
// 其它行原样保留。先备份，再原子替换。模型不在价格表里就跳过（保持未知，不编价格）。
//
// 用法：
//   node --experimental-strip-types scripts/repair-usage-charges.mjs [usage.jsonl] [--dry]
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { chargeFor } from '../src/pricing.ts';

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const file = args.find((arg) => !arg.startsWith('--')) ?? 'D:/Coopanion-Setup-0.2.8/data/home/companion/data/usage.jsonl';

if (!existsSync(file)) {
  console.error(`找不到用量账本：${file}`);
  process.exit(1);
}

const lines = readFileSync(file, 'utf8').split('\n');
let changed = 0;
let skipped = 0;
let unknownModel = 0;
let total = 0;
const byRole = new Map();
const out = lines.map((line) => {
  if (!line.trim()) return line;
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    skipped++;
    return line;
  }
  if (!record || record.version !== 2) return line;
  if (record.attempt || (Array.isArray(record.charges) && record.charges.length > 0)) return line;
  if (typeof record.role !== 'string' || !record.role.startsWith('worlds.')) return line;
  const charge = chargeFor(record.model, record, new Date(record.ts));
  if (!charge) {
    unknownModel++;
    return line;
  }
  record.charges = [charge];
  changed++;
  total += charge.amount;
  byRole.set(record.role, (byRole.get(record.role) ?? 0) + 1);
  return JSON.stringify(record);
});

console.log(`账本：${file}`);
console.log(`记录：${lines.length - 1} 行；补价：${changed} 行；坏行/跳过：${skipped}；模型未知：${unknownModel}`);
console.log(`补出的费用合计：$${total.toFixed(6)}`);
for (const [role, count] of [...byRole].sort((a, b) => b[1] - a[1])) console.log(`  ${role}: ${count} 行`);

if (dry) {
  console.log('（--dry：没有写文件）');
  process.exit(0);
}
if (changed === 0) {
  console.log('没有需要补的记录。');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = `${file}.bak-charges-${stamp}`;
copyFileSync(file, backup);
console.log(`备份：${backup}`);
const tmp = `${file}.tmp`;
writeFileSync(tmp, out.join('\n'), 'utf8');
try {
  renameSync(tmp, file);
} catch (error) {
  console.error(`替换失败（账本可能正被写入）：${error instanceof Error ? error.message : String(error)}`);
  console.error(`新文件留在：${tmp}`);
  process.exit(1);
}
console.log(`已写入：${file}`);
