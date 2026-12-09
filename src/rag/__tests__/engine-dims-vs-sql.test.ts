/**
 * **维度一致性**判据（2026-12-01 换默认引擎时立的）。
 *
 * 为什么值得单独立一条：嵌入引擎的维度同时写在**两处**——`src/cloud/rag-vectors.ts` 的
 * `CLOUD_VECTOR_ENGINES`（客户端上传/检索按它校验）与 `server/cloud-schema.sql` 里每张表的
 * `vector(N)`。两边不一致时**谁都不报错**：客户端按 768 维校验通过，云端那张表是 512 维，
 * 于是每次写入都 400、或检索永远 0 行，界面只会说"没找到相关内容"。
 *
 * 这条判据把「SQL 里的表与维度」当成事实来源，逐项与代码对账；顺带钉住
 * ①每张向量表都在代码白名单里（除了刻意留作回滚点的 bge-legacy）
 * ②检索 RPC 的 `case` 覆盖全部短名（漏一个 ⇒ 那个引擎检索永远空）。
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CLOUD_VECTOR_ENGINES, cloudVectorEngineOf, type CloudVectorEngine } from "@/cloud/rag-vectors";
import { ENGINES, isEmbeddingEngine } from "@/rag/engines";

const SQL = readFileSync(path.resolve(process.cwd(), "server/cloud-schema.sql"), "utf8");

/** 从建库脚本里抠出 `cloud_rag_vectors_<短名>` → 维度 */
function tablesInSql(): Map<string, number> {
  const out = new Map<string, number>();
  const re = /create table if not exists public\.cloud_rag_vectors_([a-z0-9]+)\s*\(([\s\S]*?)\n\);/g;
  for (const m of SQL.matchAll(re)) {
    const name = m[1];
    const dim = /embedding\s+vector\((\d+)\)/.exec(m[2])?.[1];
    if (dim) out.set(name, Number(dim));
  }
  return out;
}

/** 检索函数里 `when '<短名>' then '<表名>'` 的那份清单 */
function rpcRoutedEngines(): string[] {
  const block = /t := case engine([\s\S]*?)else null end;/.exec(SQL)?.[1] ?? "";
  return [...block.matchAll(/when\s+'([a-z0-9]+)'\s+then\s+'([a-z0-9_]+)'/g)].map((m) => m[1]);
}

describe("云端向量表维度 vs 代码白名单", () => {
  const sqlTables = tablesInSql();

  it("SQL 里确实解析到了向量表（否则下面几条是恒真）", () => {
    expect(sqlTables.size, `解析到的表：${[...sqlTables.keys()].join(",")}`).toBeGreaterThanOrEqual(5);
  });

  it("代码白名单里每个短名，在 SQL 里都有同维度的表", () => {
    for (const [engine, dim] of Object.entries(CLOUD_VECTOR_ENGINES)) {
      expect(sqlTables.has(engine), `SQL 里缺表 cloud_rag_vectors_${engine}`).toBe(true);
      expect(sqlTables.get(engine), `cloud_rag_vectors_${engine} 的维度与代码不一致`).toBe(dim);
    }
  });

  it("SQL 里每张向量表都在代码白名单里（不留孤表）", () => {
    const known = new Set(Object.keys(CLOUD_VECTOR_ENGINES));
    // 2026-12-10：默认引擎退回 bge-small ⇒ `bge`（512 维）从"回滚点"转正为正式短名，
    // 不再有例外表；现在 SQL 里有几张表，代码白名单就必须有同样几个短名。
    const extras = [...sqlTables.keys()].filter((t) => !known.has(t));
    expect(extras, `SQL 里有代码不认识的表：${extras.join(",")}（要么加进 CLOUD_VECTOR_ENGINES，要么删表）`).toEqual([]);
    // 反方向：白名单里每个短名都要在 SQL 里（上面那条已逐个查过），这里再确认没有"多出来的短名"
    expect(known.size, `白名单短名数与 SQL 表数（${sqlTables.size}）必须相等`).toBe(sqlTables.size);
  });

  it("检索 RPC 的 case 覆盖全部短名（漏一个 ⇒ 那个引擎检索永远回空）", () => {
    const routed = new Set(rpcRoutedEngines());
    for (const engine of Object.keys(CLOUD_VECTOR_ENGINES)) {
      expect(routed.has(engine), `match_rag_chunks 里没有 when '${engine}' 这条路由`).toBe(true);
    }
  });

  it("每个白名单嵌入引擎都能映射到短名，且维度与那张表一致", () => {
    const embeddingEngines = Object.keys(ENGINES).filter(isEmbeddingEngine);
    expect(embeddingEngines.length).toBe(6);   // bge-small + bge-base + e5 + gte + minilm + para
    for (const id of embeddingEngines) {
      const mapped = cloudVectorEngineOf(id);
      expect(mapped, `${id} 没有云端短名映射（上传/检索会走不到）`).not.toBeNull();
      const { engine, dim } = mapped!;
      expect(sqlTables.get(engine), `${id} → ${engine}，但 SQL 里那张表的维度对不上`).toBe(dim);
      expect((CLOUD_VECTOR_ENGINES as Record<CloudVectorEngine, number>)[engine]).toBe(dim);
    }
  });
});
