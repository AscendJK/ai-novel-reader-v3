import type { Chunk } from "./retriever";
import { ragLog } from "@/lib/logger";
import { sharedDB as db } from "@/db/database";
import { useRAGStore } from "@/stores/rag-store";
import { apiFetch } from "@/lib/api-client";
import { encodeQueryWithWorker } from "./worker-client";
import { updateAccessTime } from "./rag-cache-utils";
import { Bm25Index, fuseRrf } from "./bm25";

export type BGEProgress = EmbeddingProgress;
export type BGERetrieverData = EmbeddingRetrieverData;

export interface EmbeddingProgress { phase: "loading" | "encoding" | "done"; current?: number; total?: number; }
export interface EmbeddingRetrieverData { vectors: number[][]; chunks: Chunk[]; dim: number; }

const LRU_CACHE = new Map<string, { vectors: Float32Array[]; chunks: Chunk[]; dim: number; size: number }>();
let cacheTotalSize = 0;

/** 单次查询编码的上限：服务端 /encode 与浏览器 Worker 各一份（R-30） */
const ENCODE_WATCHDOG_MS = 60_000;

const evictListeners: Set<(key: string) => void> = new Set();
export function onLRUEvict(fn: (key: string) => void) { evictListeners.add(fn); return () => evictListeners.delete(fn); }

/** Add an entry to the LRU memory cache and evict if over limit */
export function lruAdd(key: string, vectors: Float32Array[], chunks: Chunk[], dim: number, extraBytes = 0) {
  // extraBytes：vectors 之外的额外驻留内存（如 TF-IDF 的 Float64 文档向量
  // dim×8B/条）。不传的话该类条目按 512B 计尺寸，实际不占额度，
  // "内存 LRU 100MB"上限对其形同虚设
  const size = vectors.length * dim * 4 + extraBytes;
  // Remove old entry if exists
  const old = LRU_CACHE.get(key);
  if (old) cacheTotalSize -= old.size;
  LRU_CACHE.set(key, { vectors, chunks, dim, size });
  cacheTotalSize += size;
  try { useRAGStore.getState().addLruKey(key); } catch { /* ignore */ }
  evictLRU();
}

/** Remove a specific entry from LRU cache */
export function lruDelete(key: string) {
  const entry = LRU_CACHE.get(key);
  if (entry) {
    cacheTotalSize -= entry.size;
    LRU_CACHE.delete(key);
  }
}

/** Check if key exists in LRU cache */
export function lruHas(key: string): boolean {
  return LRU_CACHE.has(key);
}

// Memory LRU is fixed at 100MB. IndexedDB capacity is managed separately.
const MEMORY_CACHE_LIMIT_MB = 100;
function getMaxCacheMB() { return MEMORY_CACHE_LIMIT_MB; }

function evictLRU() {
  const max = getMaxCacheMB() * 1024 * 1024;
  while (cacheTotalSize > max) {
    const firstKey = LRU_CACHE.keys().next().value;
    if (!firstKey) break;
    const entry = LRU_CACHE.get(firstKey)!;
    cacheTotalSize -= entry.size;
    LRU_CACHE.delete(firstKey);
    ragLog(`LRU 淘汰: ${firstKey}, 释放 ${(entry.size / 1024 / 1024).toFixed(1)}MB`);
    for (const fn of evictListeners) fn(firstKey);
  }
}

export class EmbeddingRetriever {
  vectors: Float32Array[] = [];
  private chunks: Chunk[] = [];
  private dim = 0;
  private engine: string;
  /** 懒建的 BM25 倒排表；undefined=还没建，null=确定不建（块数超上限，退化为纯向量） */
  private bm25Cache?: Bm25Index | null;

  constructor(engine: string = "Xenova/bge-small-zh-v1.5") {
    this.engine = engine;
  }

  get chunkCount() { return this.chunks.length; }
  get vectorDim() { return this.dim; }

  toData(): EmbeddingRetrieverData {
    return { vectors: this.vectors.map((v) => Array.from(v)), chunks: this.chunks, dim: this.dim };
  }

  static fromData(data: EmbeddingRetrieverData, engine: string = "Xenova/bge-small-zh-v1.5"): EmbeddingRetriever {
    const r = new EmbeddingRetriever(engine);
    r.vectors = data.vectors.map((v) => new Float32Array(v));
    r.chunks = data.chunks;
    r.dim = data.dim;
    return r;
  }

  /**
   * 从 ArrayBuffer 零拷贝创建实例
   * 使用 Float32Array.subarray 创建视图，不复制数据
   */
  static fromArrayBuffer(buffer: ArrayBuffer, chunks: Chunk[], dim: number, engine: string = "Xenova/bge-small-zh-v1.5"): EmbeddingRetriever {
    const r = new EmbeddingRetriever(engine);
    r.loadFromBuffer(buffer, chunks, dim);
    return r;
  }

  /**
   * 从 ArrayBuffer 零拷贝加载数据到当前实例
   * 使用 Float32Array.subarray 创建视图，不复制数据
   */
  loadFromBuffer(buffer: ArrayBuffer, chunks: Chunk[], dim: number): void {
    const f32 = new Float32Array(buffer);
    // R6C-6：chunks 数与向量区可容纳的行数取小——服务端版本偏斜/坏包会让两者不一致，
    // 硬按 chunks.length 切视图会越界读 undefined ⇒ NaN 分数上屏（TF-IDF 侧
    // retriever.ts 的 usable 同族防线，嵌入侧补齐）。
    const usable = Math.min(chunks.length, dim > 0 ? Math.floor(f32.length / dim) : chunks.length);
    this.vectors = Array.from({ length: usable }, (_, i) => f32.subarray(i * dim, (i + 1) * dim));
    this.chunks = chunks.slice(0, usable);
    this.dim = dim;
  }

  async init(
    novelId: string,
    _allChunks: Chunk[],
    onProgress?: (p: EmbeddingProgress) => void,
    _signal?: AbortSignal
  ): Promise<void> {
    void _signal; // 兼容接口签名：init 目前不使用 AbortSignal
    const memCacheKey = `${novelId}-${this.engine}`;

    // Check LRU memory cache first
    const memCached = LRU_CACHE.get(memCacheKey);
    if (memCached) {
      LRU_CACHE.delete(memCacheKey);
      LRU_CACHE.set(memCacheKey, memCached);
      this.vectors = memCached.vectors;
      this.chunks = memCached.chunks;
      this.dim = memCached.dim;
      onProgress?.({ phase: "done" });
      return;
    }

    onProgress?.({ phase: "loading" });

    // Check IndexedDB cache
    try {
      const cached = await db.ragCache.get(memCacheKey);
      if (cached && cached.vectorsBuffer && cached.dim > 0 && cached.chunks?.length > 0) {
        // 验证数据完整性
        const expectedBytes = cached.chunkCount * cached.dim * 4;
        if (cached.vectorsBuffer.byteLength !== expectedBytes) {
          ragLog(`缓存数据损坏: 期望 ${expectedBytes} 字节, 实际 ${cached.vectorsBuffer.byteLength} 字节`);
          await db.ragCache.delete(memCacheKey);
          // 不清空 this.vectors——fallthrough 到服务器构建
        } else {
          // 零拷贝加载
          this.loadFromBuffer(cached.vectorsBuffer, cached.chunks, cached.dim);
          useRAGStore.getState().addCachedKey(memCacheKey);
          lruAdd(memCacheKey, this.vectors, this.chunks, this.dim);
          // 更新访问记录（用于智能淘汰策略）
          updateAccessTime(novelId, this.engine);
          onProgress?.({ phase: "done" });
          return;
        }
      }
    } catch { /* no cached index */ }

    // R6C-3：init 原先还带一整条"问服务器状态 → ready 就下载 → 没有就触发构建＋轮询"
    // 的腿，但所有生产调用方都走 cacheOnly（在 init 之前就 throw），这条腿**从来没活过**
    // ——判据绿在死码上。活路由 checkAndDownloadIfReady 承担（useSearch /
    // getRelevantText 的回退链在云端也没有之后调它：只下载、不触发构建）；
    // "检索那一下顺手触发一次分钟级服务器构建"不是想要的行为，那半条腿就此删除。
    // 走到这里＝本机内存与 IndexedDB 都没有：vectors 为空，调用方按空向量降级。
  }

  /** 编码阶段看门狗：Worker 或 /encode 挂起时不能把整次检索永久吊住（R-30）。
   *  不用 AbortSignal.timeout 是因为老 iOS WebView 没有它。 */
  private async encodeWithWatchdog<T>(
    run: (signal: AbortSignal) => Promise<T | null>,
    outer?: AbortSignal,
    timeoutMs = ENCODE_WATCHDOG_MS
  ): Promise<T | null> {
    if (outer?.aborted) return null;
    const ctrl = new AbortController();
    const onOuterAbort = () => ctrl.abort();
    outer?.addEventListener("abort", onOuterAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await run(ctrl.signal);
    } catch (e) {
      if (outer?.aborted || ctrl.signal.aborted) {
        ragLog(e instanceof Error && e.name === "AbortError" ? "查询编码已取消" : `查询编码中断: ${e}`);
        return null;
      }
      throw e;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuterAbort);
    }
  }

  /** 该索引是否携带章节索引——范围过滤的前提（与 Retriever 同名方法） */
  supportsChapterRange(): boolean {
    return this.chunks.some((c) => typeof c.chapterIndex === "number");
  }

  /** 向量数与 chunk 数必须一致：缓存被截断时点积会读出 undefined 并静默产出 NaN 分数 */
  isConsistent(): boolean {
    return this.vectors.length === this.chunks.length && this.dim > 0;
  }

  async search(query: string, topK: number = 15, opts?: { signal?: AbortSignal }): Promise<{ chunk: Chunk; score: number }[]> {
    if (this.vectors.length === 0) return [];
    if (!this.isConsistent()) {
      console.warn(`[rag] 嵌入索引不完整：${this.chunks.length} 个 chunk 对应 ${this.vectors.length} 条向量（dim=${this.dim}），建议重新构建`);
      return [];
    }
    if (opts?.signal?.aborted) return [];
    let qVec: Float32Array | null = null;

    // Try server-side encoding first
    qVec = await this.encodeWithWatchdog(async (signal) => {
      try {
        const resp = await apiFetch("/api/rag/encode", {
          method: "POST",
          signal,
          body: JSON.stringify({ texts: [query], engine: this.engine }),
        });
        if (!resp.ok) return null;   // 含 400（引擎不在服务端白名单）→ 走本地编码
        const data = (await resp.json()) as { vectors?: unknown[] };
        // 校验服务器响应结构，避免意外数据损坏
        if (Array.isArray(data.vectors) && data.vectors[0] !== undefined) {
          return new Float32Array(data.vectors[0] as number[]);
        }
        return null;
      } catch {
        return null; // Server offline / 超时 / 取消 —— 一律回退本地编码
      }
    }, opts?.signal);

    // Fall back to client-side encoding (offline). Runs in a Worker first.
    if (!qVec) {
      ragLog("服务器编码不可用, 尝试浏览器端编码(Worker)...");
      qVec = await this.encodeWithWatchdog(
        (signal) => encodeQueryWithWorker(query, this.engine, { signal }).catch(() => null),
        opts?.signal
      );
    }

    if (!qVec) {
      ragLog(opts?.signal?.aborted ? "查询已取消" : "查询编码失败, 返回空");
      return [];
    }
    if (opts?.signal?.aborted) return [];

    // 验证向量维度
    if (qVec.length !== this.dim) {
      ragLog(`查询向量维度不匹配: 期望 ${this.dim}, 实际 ${qVec.length}`);
      return [];
    }

    const scores = this.vectors.map((v, i) => {
      let dot = 0;
      for (let j = 0; j < qVec!.length; j++) dot += qVec![j] * v[j];
      return { index: i, score: dot };
    });
    scores.sort((a, b) => b.score - a.score);

    // ── 混合检索（2026-12-10）：向量腿 + BM25 字面腿，用 RRF 融合 ──────────────
    //
    // 为什么要第二条腿：bge-small 只有 512 维，小说里的人名/功法名/地名（"青竹蜂云剑"
    // "虚天殿"）根本不在它词表里，纯向量对这类查询近乎失明；BM25 靠字面命中一抓一个准。
    //
    // 为什么在客户端建倒排表：chunks 本来就随索引下发并缓存在 IndexedDB 里，从这里推导
    // **不需要改服务端、也不需要重建已有索引**。
    //
    // 融合后返回的 score 是**归一化的 RRF 分**（最高那条恒为 1.000）：RRF 只看排名，免疫
    // 余弦(0.3~0.9) 与 BM25(0~几十) 的量纲差；归一化是为了让界面与 AI 提示词里的"相关度"
    // 随顺序单调——否则会出现"0.25 排在 0.60 前面"这种看着像 bug 的画面。
    const bm25 = this.getBm25Index();
    if (bm25) {
      const pool = Math.max(topK * 3, 30);   // 两条腿各取这么多进融合池
      const vectorHits = scores.slice(0, pool).map((s) => ({ index: s.index, score: s.score }));
      const lexicalHits = bm25.search(query, { limit: pool });
      if (lexicalHits.length > 0) {
        const fused = fuseRrf([vectorHits, lexicalHits], { limit: topK });
        const maxScore = fused.length > 0 ? fused[0].score : 1;
        return fused.map((h) => ({
          chunk: this.chunks[h.index],
          score: maxScore > 0 ? h.score / maxScore : 0,
        }));
      }
    }

    return scores.slice(0, topK).map((s) => ({ chunk: this.chunks[s.index], score: s.score }));
  }

  /**
   * 懒建 BM25 倒排表（每份索引只建一次）。
   * 块数超过 `Bm25Index.MAX_CHUNKS` 时返回 null，检索退化为纯向量——
   * 宁可少一条腿，也不要把浏览器内存撑爆。
   */
  private getBm25Index(): Bm25Index | null {
    if (this.bm25Cache !== undefined) return this.bm25Cache;   // 已建过（含"确定不建"的 null）
    // 单元粒度＝块本身（500 字），**不切细单元**。
    //
    // 2026-12-10 实测（真小说 400 块 / 50 道字面题 + 10 道语义题）：
    //   纯向量        字面 top1 18%  语义 30%
    //   块级 500      字面 top1 40%  语义 60%   ← 就用这档
    //   细 150·max    字面 40%       语义 60%
    //   细 150·avg    字面 38%       语义 70%
    //   细 100·avg    字面 42%       语义 60%
    //   细 200·avg    字面 42%       语义 70%
    //   细 250·avg    字面 36%       语义 60%
    // ⇒ **混合检索本身收益巨大（18%→40%、30%→60%），而"切细单元"最多与块级持平（±1 题）。**
    //   按"没有证据证明有收益就不加复杂度"，这里默认不切；`Bm25Options.fineUnitChars`
    //   仍保留为可选参数，将来有更好的数据可以再开。
    this.bm25Cache = Bm25Index.build(this.chunks.map((c) => c.content ?? ""));
    if (this.bm25Cache === null) {
      ragLog(`索引块数 ${this.chunks.length} 超过 BM25 上限，本轮只用向量检索`);
    }
    return this.bm25Cache;
  }

  dispose() {
    this.bm25Cache = undefined;   // 索引已作废，倒排表必须跟着扔（否则下次检索用的是旧正文）
    this.vectors = [];
    this.chunks = [];
    this.dim = 0;
  }
}

export { EmbeddingRetriever as BGERetriever };
