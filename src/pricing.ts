/**
 * 给线程自报的用量配一份 Core 能认的费用快照（Charge）。
 *
 * 主 session 的请求由 provider 自带价格，账本里每条记录都有 `charges`；World 自报用量只交
 * token，账本里没有价格，用量页就会把「线程」这一组显示成「未知」。这里按 DeepSeek 的公开价格
 * 算一份，结构跟 `cortico-provider-coo` 生成的一致，`reportUsage` 时一起交上去即可。
 *
 * 价格表与 provider 的 `pricing.ts` 保持同步（2026-09-22 读取；峰时 01:00–04:00、06:00–10:00 UTC
 * 工作日双倍）。模型不在表里就不报价——宁可显示未知，也不用一个错的价格糊上去。
 */

/** Core 的 `Charge`；只声明用得上的字段，其余由 Core 原样保存。 */
export interface Charge {
  quote: {
    id: string;
    currency: string;
    basis: 'marginal' | 'equivalent';
    source: string;
    capturedAt: string;
    rules: Array<{ meter: string; perMillion: number }>;
    timeWindows: Array<{
      from: string;
      to: string;
      timezone: string;
      weekdays: number[];
      rules: Array<{ meter: string; perMillion: number }>;
    }>;
  };
  amount: number;
  knownAmount: number;
  missing: string[];
  lines: Array<{ meter: string; unit: string; quantity: number; perMillion: number; amount: number }>;
}

export interface PriceUsage {
  promptTokens: number;
  completionTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
}

interface ModelPrice {
  cachedInput: number;
  uncachedInput: number;
  output: number;
}

/** 与 cortico-provider-coo 的 OFF_PEAK 表一致（USD / 百万 token）。 */
const PRICES: Record<string, ModelPrice> = {
  'deepseek-flash': { cachedInput: 0.003, uncachedInput: 0.15, output: 0.6 },
  'deepseek-v4-pro': { cachedInput: 0.022, uncachedInput: 0.66, output: 1.98 },
};

const SOURCE = 'https://api-docs.deepseek.com/quick_start/pricing (2026-09-22)';
const PEAK_WINDOWS = [['01:00', '04:00'], ['06:00', '10:00']] as const;
const WORKDAYS = [1, 2, 3, 4, 5];

const rulesOf = (price: ModelPrice, factor: number): Array<{ meter: string; perMillion: number }> => [
  { meter: 'cachedInput', perMillion: +(price.cachedInput * factor).toFixed(6) },
  { meter: 'uncachedInput', perMillion: +(price.uncachedInput * factor).toFixed(6) },
  { meter: 'output', perMillion: +(price.output * factor).toFixed(6) },
];

/** 请求时刻落在 DeepSeek 峰时窗口里（UTC 工作日，半开区间）。 */
export function isPeak(at: Date): boolean {
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return false;
  const minutes = at.getUTCHours() * 60 + at.getUTCMinutes();
  return PEAK_WINDOWS.some(([from, to]) => {
    const [fh, fm] = from.split(':').map(Number);
    const [th, tm] = to.split(':').map(Number);
    return minutes >= fh * 60 + fm && minutes < th * 60 + tm;
  });
}

/** 一次调用的价格；模型不认识时返回 null（账本保持「未知」）。 */
export function chargeFor(model: string, usage: PriceUsage, at: Date = new Date()): Charge | null {
  const price = PRICES[model];
  if (!price) return null;
  const factor = isPeak(at) ? 2 : 1;
  const cached = Math.max(0, usage.cacheHitTokens);
  const uncached = Math.max(0, usage.promptTokens - cached);
  const output = Math.max(0, usage.completionTokens);
  const perMillion = {
    cachedInput: price.cachedInput * factor,
    uncachedInput: price.uncachedInput * factor,
    output: price.output * factor,
  };
  const lines = [
    { meter: 'cachedInput', unit: 'token', quantity: cached, perMillion: perMillion.cachedInput, amount: cached * perMillion.cachedInput / 1_000_000 },
    { meter: 'uncachedInput', unit: 'token', quantity: uncached, perMillion: perMillion.uncachedInput, amount: uncached * perMillion.uncachedInput / 1_000_000 },
    { meter: 'output', unit: 'token', quantity: output, perMillion: perMillion.output, amount: output * perMillion.output / 1_000_000 },
  ];
  const amount = lines.reduce((sum, line) => sum + line.amount, 0);
  return {
    quote: {
      id: `deepseek:${model}`,
      currency: 'USD',
      basis: 'marginal',
      source: SOURCE,
      capturedAt: at.toISOString(),
      rules: rulesOf(price, factor),
      timeWindows: PEAK_WINDOWS.map(([from, to]) => ({
        from, to, timezone: 'UTC', weekdays: WORKDAYS, rules: rulesOf(price, 2),
      })),
    },
    amount,
    knownAmount: amount,
    missing: [],
    lines,
  };
}
