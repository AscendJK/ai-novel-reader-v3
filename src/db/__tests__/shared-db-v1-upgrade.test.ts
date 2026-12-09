/**
 * 共享库 v1 → **v3** 的真升级（B5 的另一半）。
 *
 * v2 给 ragCache 加了 lastAccessed/accessCount 两枚索引；v3（2026-12-01）清掉"引擎已退役"的缓存行。
 * 最怕的是升级时把设置或**还有用的**缓存行弄丢，所以这里两头都钉：
 * 退役引擎的行要没、白名单引擎的行要原样在、设置行要在。
 */
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { describe, it, expect, afterAll } from "vitest";

const DB_NAME = "ai-novel-reader-shared";
const legacy = new Dexie(DB_NAME);
legacy.version(1).stores({
  settings: "key",
  ragCache: "id, novelId, engine, createdAt",
});
await legacy.open();
await legacy.table("settings").put({ key: "theme:global", value: "dark" });
// 退役引擎（从未进过白名单的一只 id）：v3 迁移应当删掉
await legacy.table("ragCache").put({
  id: "legacy-cache", novelId: "n1", engine: "Xenova/bge-large-zh-v1.5",
  vectorsBuffer: new Uint8Array([9, 8, 7]).buffer,
  chunks: [{ id: "c1", content: "旧缓存" }], dim: 3, chunkCount: 1, createdAt: 100,
});
// 对照臂：**白名单引擎**的缓存行，迁移必须原样留下（只清"退役引擎"，不是清全部）
await legacy.table("ragCache").put({
  id: "keep-cache", novelId: "n3", engine: "Xenova/bge-small-zh-v1.5",
  vectorsBuffer: new Uint8Array([1, 2, 3]).buffer,
  chunks: [{ id: "c3", content: "要留的缓存" }], dim: 3, chunkCount: 1, createdAt: 300,
});
legacy.close();

const { sharedDB } = await import("../database");
await sharedDB.open();

afterAll(async () => {
  sharedDB.close();
  await Dexie.delete(DB_NAME);
});

describe("B5｜共享库 v1 升级到 v3（v2 加索引，v3 清退役引擎缓存）", () => {
  it("设置行还在、退役引擎的缓存被清、白名单引擎的缓存原样留", async () => {
    expect(sharedDB.verno).toBe(3);
    expect((await sharedDB.settings.get("theme:global"))?.value).toBe("dark");
    // 退役引擎那一行：id 再也不会被命中，但会白占 IndexedDB 配额 ⇒ v3 应当删掉它
    expect(await sharedDB.ragCache.get("legacy-cache")).toBeUndefined();
    // 对照臂：白名单内引擎的行必须原样留着（迁移只清"退役引擎"，不是清全部）
    const keep = await sharedDB.ragCache.get("keep-cache");
    expect(keep?.chunkCount).toBe(1);
    expect(new Uint8Array(keep!.vectorsBuffer)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("v2 新索引可用：按 lastAccessed/accessCount 查得到新写入的行", async () => {
    await sharedDB.ragCache.put({
      id: "new-cache", novelId: "n2", engine: "Xenova/bge-small-zh-v1.5",
      vectorsBuffer: new ArrayBuffer(4), chunks: [], dim: 1, chunkCount: 0,
      createdAt: 200, lastAccessed: 12345, accessCount: 2,
    });
    expect(await sharedDB.ragCache.where("lastAccessed").equals(12345).count()).toBe(1);
    expect(await sharedDB.ragCache.where("accessCount").equals(2).count()).toBe(1);
  });
});
