/**
 * 云端向量底座（件三）的读写层——「存与查」的那一半。
 *
 * **口径（方案 docs/纯网页用户功能对齐方案.md 件三）**：
 * - **编码不在前端做**：`embedProvider` 是那只接口位，今天唯一实现是「不可用」占位；
 *   制作人的付费公共服务器好了，填一只 HTTP 实现（收正文分块、回浮点数组）即亮。
 * - **先本地再上云（他拍）**：向量回浏览器先写本机 ragCache，再由这里批量 upsert 上云；
 *   服务器零凭据、不碰云端，钥匙问题一票否决过「直写云端」那条路。
 * - **书共享 ⇒ 向量共享**：select 全放行（RLS `using (true)`）；写只认自己；删给本人与 admin。
 * - 检索走 `POST /rest/v1/rpc/match_rag_chunks`（pgvector 余弦距离，`security invoker`
 *   走调用者 RLS）——是 POST，不触 DELETE 那份静态判据。
 *
 * 打公网纪律：走 `client.ts` 那只手（`cloudHeaders`／`CloudError` 分类照用），
 * 不起新的路；表名/函数名留在代码里是**数据结构**不是凭证（口径 ㉓ 同源）。
 */

import {
  assertSendable,
  cloudHeaders,
  CloudError,
  normalizeCloudUrl,
  restUrlOf,
  type CloudConfig,
  type CloudFetch,
  type CloudSession,
} from "./client";

/**
 * **每引擎一张表（2026-10-18 制作人拍「乙」）**：五只白名单引擎逐只真编码实测的维度
 * （bge=512，其余四只=384），云端按引擎短名分表（`cloud_rag_vectors_<短名>`），
 * 检索走带 engine 参数的 RPC 路由。同维不同引擎不互撞（后端 R-29 的云端对等堵法）。
 * 换模型/加引擎＝这里加一行映射＋SQL 加一张表。
 */
export type CloudVectorEngine = "bge" | "bge768" | "gte" | "e5" | "minilm" | "para";

export const CLOUD_VECTOR_ENGINES: Record<CloudVectorEngine, number> = {
  bge: 512,
  bge768: 768,
  gte: 384,
  e5: 384,
  minilm: 384,
  para: 384,
};

/** 白名单引擎 id（`src/rag/engines.ts` 那套）→ 云端短名与维度 */
export function cloudVectorEngineOf(engineId: string): { engine: CloudVectorEngine; dim: number } | null {
  switch (engineId) {
    // 2026-12-10：默认引擎退回 bge-small ⇒ 云端恢复用旧短名 `bge`（512 维表
    // `cloud_rag_vectors_bge`，那张表当初就作为回滚点保留着，数据可直接复用）。
    // bge-base 仍留在白名单里，它的 768 维继续走 `bge768` 表。
    case "Xenova/bge-small-zh-v1.5": return { engine: "bge", dim: CLOUD_VECTOR_ENGINES.bge };
    case "Xenova/bge-base-zh-v1.5": return { engine: "bge768", dim: CLOUD_VECTOR_ENGINES.bge768 };
    case "Xenova/gte-small": return { engine: "gte", dim: CLOUD_VECTOR_ENGINES.gte };
    case "Xenova/multilingual-e5-small": return { engine: "e5", dim: CLOUD_VECTOR_ENGINES.e5 };
    case "Xenova/all-MiniLM-L6-v2": return { engine: "minilm", dim: CLOUD_VECTOR_ENGINES.minilm };
    case "Xenova/paraphrase-multilingual-MiniLM-L12-v2": return { engine: "para", dim: CLOUD_VECTOR_ENGINES.para };
    default: return null;
  }
}

function cloudVectorTableOf(engine: CloudVectorEngine): string {
  return `cloud_rag_vectors_${engine}`;
}
export const CLOUD_RPC_MATCH = "match_rag_chunks";

/** 一块向量：与建库 SQL 那张表一一对应 */
export interface CloudVectorChunk {
  novelHash: string;
  chunkIndex: number;
  embedding: number[];
  chunkText: string;
  chapterIndex?: number;
}

export interface VectorUploadOutcome {
  status: "done" | "skipped" | "failed";
  reason?: string;
  sent: number;
}

/** 编码腿的接口位：付费服务器好了填一只实现。今天没有实现＝这一格是关着的 */
export type EmbedProvider = (texts: string[]) => Promise<number[][]>;

/** 今天唯一的实现：明说「没有编码服务」。绝不算一个假向量出来 */
export const noEmbedProvider: EmbedProvider = () => Promise.reject(new Error("向量服务未配置"));

let embedProvider: EmbedProvider = noEmbedProvider;

/** 付费服务器接入点：设置那只实现（只该在启动装配层调，不许到处乱换） */
export function setEmbedProvider(p: EmbedProvider): void {
  embedProvider = p;
}

export function hasEmbedProvider(): boolean {
  return embedProvider !== noEmbedProvider;
}

/** 给 RAG 链路用：查这本书有没有云端向量（一发轻的 select count，只取一列） */
export async function cloudVectorCount(
  cfg: CloudConfig,
  session: CloudSession,
  novelHash: string,
  engine: CloudVectorEngine,
  deps: { cloudFetch?: CloudFetch } = {},
): Promise<number> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  const { cloudFetch = fetch as unknown as CloudFetch } = deps;
  const url = restUrlOf(baseUrl, cloudVectorTableOf(engine), `novel_hash=eq.${encodeURIComponent(novelHash)}&select=chunk_index`);
  let res: Response;
  try {
    res = await cloudFetch(url, { headers: cloudHeaders(cfg, session), signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new CloudError("server", res.status, text);
  try {
    const rows = JSON.parse(text || "[]") as unknown[];
    return Array.isArray(rows) ? rows.length : 0;
  } catch {
    throw new CloudError("server", res.status, text);
  }
}

/**
 * 批量 upsert（一整本书建好后那一趟）。主键 `(novel_hash, chunk_index)`，
 * **`ignore-duplicates` 而不是 merge**（真云实测 2026-10-18，坑账续一格）：
 * 向量是**共享**的——第二个人编码同一本书时，撞上别人名下的块，
 * `merge-duplicates` 会把冲突转成 UPDATE，而 update 策略只认自己 ⇒ **整批 403**，
 * 这本书的向量永远上不去。ignore 语义＝"已经有那一块就用云上现有的"，正合共享口径：
 * 同一块正文谁都编得出一样的向量，谁先到归谁，后来者不覆盖也不炸。
 * （自己的块要更新走不了这条路——可自己的块本就由"删了重建"或换 hash 表达，无此需求。）
 */
export async function uploadCloudVectors(
  cfg: CloudConfig,
  session: CloudSession,
  chunks: CloudVectorChunk[],
  engine: CloudVectorEngine,
  deps: { cloudFetch?: CloudFetch; timeoutMs?: number; batchSize?: number } = {},
): Promise<VectorUploadOutcome> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) return { status: "skipped", reason: "no_config", sent: 0 };
  assertSendable(cfg);
  if (chunks.length === 0) return { status: "done", sent: 0 };
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 30000, batchSize = 200 } = deps;
  const dim = CLOUD_VECTOR_ENGINES[engine];
  let sent = 0;
  // 一块向量按维度计：512 维 float 文本约 10KB，200 块 ≈ 2MB 一发，别让单发把网关顶爆
  for (let i = 0; i < chunks.length; i += batchSize) {
    const batch = chunks.slice(i, i + batchSize).map((c) => {
      if (c.embedding.length !== dim) {
        throw new CloudError("server", 0, `向量维度不符：引擎 ${engine} 期望 ${dim}，实际 ${c.embedding.length}`);
      }
      return {
        novel_hash: c.novelHash,
        chunk_index: c.chunkIndex,
        embedding: c.embedding,
        chunk_text: c.chunkText,
        chapter_index: c.chapterIndex ?? null,
      };
    });
    let res: Response;
    try {
      res = await cloudFetch(
        restUrlOf(baseUrl, cloudVectorTableOf(engine), `on_conflict=${encodeURIComponent("novel_hash,chunk_index")}`),
        {
          method: "POST",
          headers: cloudHeaders(cfg, session, { "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates" }),
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
    } catch (e) {
      return { status: "failed", reason: String((e as Error)?.message ?? e), sent };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { status: "failed", reason: `${res.status} ${text.slice(0, 200)}`, sent };
    }
    sent += batch.length;
  }
  return { status: "done", sent };
}

/** 检索回来的一块 */
export interface VectorMatch {
  chunkIndex: number;
  chunkText: string;
  chapterIndex?: number;
  /** 余弦距离（0＝同向）；调用方要相似度就自己换算 */
  distance: number;
}

/** 查询向量按 RPC 余弦距离取前 match_count 块（按 engine 路由到对应表）。云端没有这本书的向量＝回空数组（不是错） */
export async function searchCloudVectors(
  cfg: CloudConfig,
  session: CloudSession,
  queryEmbedding: number[],
  novelHash: string,
  engine: CloudVectorEngine,
  matchCount = 8,
  deps: { cloudFetch?: CloudFetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<VectorMatch[]> {
  const baseUrl = normalizeCloudUrl(cfg.baseUrl);
  if (!baseUrl || !cfg.publishableKey) throw new CloudError("no_config", 0, "");
  assertSendable(cfg);
  const dim = CLOUD_VECTOR_ENGINES[engine];
  if (queryEmbedding.length !== dim) {
    throw new CloudError("server", 0, `查询向量维度不符：引擎 ${engine} 期望 ${dim}，实际 ${queryEmbedding.length}`);
  }
  const { cloudFetch = fetch as unknown as CloudFetch, timeoutMs = 15000, signal } = deps;
  const url = `${baseUrl}/rest/v1/rpc/${CLOUD_RPC_MATCH}`;
  let res: Response;
  try {
    res = await cloudFetch(url, {
      method: "POST",
      headers: cloudHeaders(cfg, session, { "Content-Type": "application/json" }),
      body: JSON.stringify({ query_embedding: queryEmbedding, novel_hash: novelHash, engine, match_count: matchCount }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new CloudError("offline", 0, String((e as Error)?.message ?? e));
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new CloudError("server", res.status, text);
  try {
    const rows = JSON.parse(text || "[]") as { chunk_index: number; chunk_text: string; chapter_index: number | null; distance: number }[];
    return rows.map((r) => ({
      chunkIndex: r.chunk_index,
      chunkText: r.chunk_text,
      chapterIndex: r.chapter_index ?? undefined,
      distance: r.distance,
    }));
  } catch {
    throw new CloudError("server", res.status, text);
  }
}
