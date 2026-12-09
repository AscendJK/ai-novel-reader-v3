/**
 * 编码服务的 HTTP 客户端（件三那只"真实现"）。
 *
 * **合同＝后端既有路由 `POST /api/rag/encode`（server/routes/rag.js:109）**：
 * 请求 `{ texts: string[], engine: <白名单完整引擎 id> }`，回 `{ vectors: number[][] }`。
 * 这只手只对服务器说话——不碰云数据库、不碰用户身份、零凭据。
 *
 * **接线（制作人 2026-10-18 拍做）**：地址复用后端那格「服务器地址」（`serverUrl`）——
 * 编码服务就挂在他后端同源（`/api/rag/encode`），不新增第二个地址设置项；
 * 没配服务器（纯网页用户）＝这只手不装，占位实现照旧一发不多发。
 *
 * 红的形状：非 2xx／非 JSON／vectors 不是数组／长度与 texts 不符／维度与引擎映射不符
 * ——全部 throw，由 `getQueryEmbeddingViaProvider`／RAG 链路的既有 catch 静默降级。
 */

import { cloudVectorEngineOf, type CloudVectorEngine } from "@/cloud/rag-vectors";

export interface EncodeRequest {
  engine: string;
  texts: string[];
}

const ENCODE_TIMEOUT_MS = 30_000;

/** 云端短名 → 白名单完整引擎 id（后端 /encode 认的是全 id，R-29 白名单同源） */
export function engineIdOf(engine: CloudVectorEngine): string {
  switch (engine) {
    // 2026-12-10：默认引擎退回 bge-small ⇒ 短名 `bge` 对应 512 维的 small；
    // bge-base（768 维）继续用 `bge768` 短名，两者并存。
    case "bge": return "Xenova/bge-small-zh-v1.5";
    case "bge768": return "Xenova/bge-base-zh-v1.5";
    case "gte": return "Xenova/gte-small";
    case "e5": return "Xenova/multilingual-e5-small";
    case "minilm": return "Xenova/all-MiniLM-L6-v2";
    case "para": return "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
  }
}

/** 发一批文本去编码。失败 throw（调用方降级）；成功回与 texts 等长的向量数组 */
export async function encodeViaServer(
  serverUrl: string,
  engine: CloudVectorEngine,
  texts: string[],
  deps: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<number[][]> {
  const dim = cloudVectorEngineOf(engineIdOf(engine))?.dim;
  if (!dim) throw new Error(`未知编码引擎: ${engine}`);
  const { fetchImpl = fetch, timeoutMs = ENCODE_TIMEOUT_MS } = deps;
  const url = `${serverUrl.replace(/\/+$/, "")}/api/rag/encode`;
  // 后端 /encode 要会话（authNovel）：带上后端那把 token（与同步同一把，sync-token）。
  // 没登录后端（纯云用户直连付费服务器形状）＝不带，由服务器侧决定收不收。
  const syncToken = typeof localStorage !== "undefined" ? localStorage.getItem("sync-token") : null;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (syncToken) headers.Authorization = `Bearer ${syncToken}`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ engine: engineIdOf(engine), texts } satisfies EncodeRequest),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`编码服务不可达: ${e instanceof Error ? e.message : e}`, { cause: e });
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`编码服务回 ${res.status}: ${body.slice(0, 120)}`);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(await res.text());
  } catch {
    throw new Error("编码服务回了非 JSON 正文");
  }
  const vectors = (payload as { vectors?: unknown })?.vectors;
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error(`编码服务向量数不符：要 ${texts.length} 条，回 ${Array.isArray(vectors) ? vectors.length : "非数组"}`);
  }
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length !== dim || v.some((x) => typeof x !== "number" || !Number.isFinite(x))) {
      throw new Error(`编码服务向量形状不符：引擎 ${engine} 期望 ${dim} 维有限数`);
    }
  }
  return vectors as number[][];
}


/**
 * 装配：把这只 HTTP 实现接进云端向量层（查询向量那半共用同一只）。
 * 没配服务器地址时**什么都不装**（占位照旧）——调用方在启动装配层调一次。
 * @returns 是否装上了（测试与诊断用）
 */
export async function installServerEmbedProvider(): Promise<boolean> {
  const { getEffectiveServerUrl } = await import("@/lib/api-client");
  const { setEmbedProvider } = await import("@/cloud/rag-vectors");
  const { setCloudQueryProvider } = await import("@/rag/cloud-query");
  const serverUrl = getEffectiveServerUrl();
  if (!serverUrl) return false;
  const provider = async (texts: string[]) => {
    const { useRAGStore } = await import("@/stores/rag-store");
    const eng = cloudVectorEngineOf(useRAGStore.getState().engine);
    if (!eng) throw new Error("当前引擎不在云端向量白名单内");
    return encodeViaServer(serverUrl, eng.engine, texts);
  };
  setEmbedProvider(provider);
  setCloudQueryProvider(provider);
  // 不走 ragLog：装配日志会进 RAG 导出时间线，而 P2 判据要求导出每行带时刻（装配行没有）。
  console.info("[encode-client] 编码服务已接（serverUrl 已配置）");
  return true;
}
