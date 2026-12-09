/**
 * Shared engine configuration for server-side code.
 * Maps engine IDs to Transformers.js model keys.
 */

export const ENGINE_MODEL_MAP = {
  "Xenova/bge-small-zh-v1.5": "Xenova/bge-small-zh-v1.5",
  "Xenova/bge-base-zh-v1.5": "Xenova/bge-base-zh-v1.5",
  "Xenova/gte-small": "Xenova/gte-small",
  "Xenova/multilingual-e5-small": "Xenova/multilingual-e5-small",
  "Xenova/all-MiniLM-L6-v2": "Xenova/all-MiniLM-L6-v2",
  "Xenova/paraphrase-multilingual-MiniLM-L12-v2": "Xenova/paraphrase-multilingual-MiniLM-L12-v2",
};

// 2026-12-10：默认引擎**退回 bge-small-zh-v1.5（512 维）**，bge-base 仍留在白名单里作为可选项。
//
// 为什么退：2026-12-09~10 用真小说（《凡人修仙传》真实分块）做了多轮 A/B，结论是
// 「换更大模型不划算」——
//   · bge-base（768）：pooling 用错时从 34% 掉到 3%；即使按 BERT 的 cls 修对，仍不如 small；
//     它在 500 字长块上会「表征坍缩」（20 个无关段落两两相似度中位 0.873，small 是 0.768）。
//   · EmbeddingGemma-300M：top-1 比 small 高 0~13 点（9 题样本波动大），但**慢 8.7 倍**、
//     模型大 13 倍（295MB）。「大块换速度」的实验也失败：块从 500 字放到 1000 字，
//     small 的 top-1 从 78% 崩到 44%。
//   · Qwen3-Embedding-0.6B：top-1 与小模型持平，却慢 31 倍 ⇒ 直接否决。
// ⇒ 结论：**现状（bge-small + 500 字块）已经是这套语料下的甜点**，提升检索要靠
//   混合检索/重排序/查询改写，而不是换更大的嵌入模型。
// 详见 docs/新模型评测-三模型对比-2026-12-10.md。
export const DEFAULT_ENGINE = "Xenova/bge-small-zh-v1.5";

/** Set of valid engine IDs for whitelist validation */
export const VALID_ENGINES = new Set(Object.keys(ENGINE_MODEL_MAP));

/**
 * Resolve engine ID to Transformers.js model key.
 * Only accepts engines in the whitelist; unknown engines fall back to default.
 *
 * 必须走 Set 而不是 `ENGINE_MODEL_MAP[engine]`：对象取值会顺着原型链找到
 * `constructor`/`toString` 这些真值，于是 modelKey 变成一个函数而不是字符串
 * （round 3 R-81，写用例时撞出来的）。
 * @param {string} engine - Engine ID (e.g. "Xenova/bge-small-zh-v1.5")
 * @returns {string} Model key for Transformers.js
 */
export function resolveModelKey(engine) {
  if (typeof engine === "string" && VALID_ENGINES.has(engine)) return ENGINE_MODEL_MAP[engine];
  return DEFAULT_ENGINE;
}

/** 白名单判定：路由层必须在入口就拒绝未知引擎 */
export function isAllowedEngine(engine) {
  return typeof engine === "string" && VALID_ENGINES.has(engine);
}

/** 给 400 响应用的可读白名单 */
export function allowedEngineList() {
  return [...VALID_ENGINES];
}
