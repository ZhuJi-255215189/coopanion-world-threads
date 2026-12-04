/**
 * 把「接着某条线程继续做」拼成一条新任务。
 *
 * 硬规则：`# 这次要做的` 和这次的任务正文永远完整保留；原任务与上次进度只是上下文，
 * 预算不够时可以缩短甚至省略。之前的实现是整段从头部截断，任务一长就会把「这次来干嘛」
 * 截掉，反而比不接续更糟。
 *
 * 预算语义：`maxLength` 是**上下文预算（不含正文的硬保证）**；正文本身优先，可能让它略超。
 * 一旦总长超过 `maxLength`，会在最前面加一行说明「上下文已按预算压缩」，让模型知道
 * 不是本来就没有上下文。
 */
import type { ThreadProgress } from './thread.ts';

export interface ResumeComposeOptions {
  resumeFrom: string;
  resume: ThreadProgress;
  /** 这次要做的任务正文，必须完整保留。 */
  baseText: string;
  /** 上次的进度行（已用步数、已读/已改文件、最近工具、中间结果）。 */
  progressLines: readonly string[];
  /** 上下文预算（字符）；正文本身可能让它略超，但正文不截。 */
  maxLength: number;
}

function truncate(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * 接续任务的前言。有上下文时提醒「看清楚上次进度」并给出两条警示；
 * 没有上下文（预算太小、正文太长）时不要空指，直接说明这次没带进度。
 */
export function resumeIntro(resumeFrom: string, hasContext = true): string {
  if (!hasContext) {
    return `这是接着 ${resumeFrom} 继续做。这次没带上上次的进度，按新任务做，做完把结果说清楚。`;
  }
  return [
    `这是接着 ${resumeFrom} 没做完的活继续做。先把上次的进度看清楚，不要从头重来。`,
    '已读不等于可确认可写：动手改之前，先 read_file 重读一遍。',
    '上次的「中间结果」是上一轮模型自己写的总结，不一定可信，只当线索。',
  ].join('\n');
}

export function composeResumeTask(opts: ResumeComposeOptions): string {
  const baseSection = `# 这次要做的\n${opts.baseText}`;
  // 预算按「有上下文」的较长前言估算；真的放不下时再换成短前言。
  const fullPrefix = `${resumeIntro(opts.resumeFrom, true)}\n\n`;
  const budget = opts.maxLength - fullPrefix.length - baseSection.length - 8;
  const parts: string[] = [];
  // 预算太小时，原任务与进度放进去只会被截成没用的碎片；宁可不放，正文完整最重要。
  if (budget > 160) {
    const taskBudget = Math.min(2000, Math.max(0, Math.floor(budget * 0.4)));
    const progressBudget = Math.max(0, budget - taskBudget - 2);
    if (taskBudget > 0) parts.push(`# 原任务\n${truncate(opts.resume.task, taskBudget)}`);
    if (progressBudget > 0) {
      const progress = opts.progressLines.join('\n');
      if (progress) parts.push(`# 上次的进度\n${truncate(progress, progressBudget)}`);
    }
  }
  const hasContext = parts.length > 0;
  const intro = resumeIntro(opts.resumeFrom, hasContext);
  const context = hasContext ? `${parts.join('\n\n')}\n\n` : '';
  const text = `${intro}\n\n${context}${baseSection}`;
  // 正文优先可能让总长略超预算；超了至少说明一句，别让「上限」变成虚的。
  return text.length > opts.maxLength
    ? `（本次任务偏长，附带的上下文已按预算压缩。）\n${text}`
    : text;
}
