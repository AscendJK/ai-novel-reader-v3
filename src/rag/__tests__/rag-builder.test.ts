/**
 * `server/rag-builder.js` 的队列/状态/落库判据。
 *
 * 这一只文件原先只有 9.6% 语句覆盖：只被 `rag-worker.test.ts` 间接 import 到模块头，
 * 真正的 queue／fingerprint／worker 三态一条都没走。这里不改编排代码，只把
 * `node:worker_threads` 换成可控的假 Worker，让真 SQLite（`:memory:`）走完整条链。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

process.env.NOVEL_READER_DB_PATH = ":memory:";

const workerMock = vi.hoisted(() => {
  type Handler = (value: unknown) => void;
  class FakeWorker {
    static instances: FakeWorker[] = [];
    handlers = new Map<string, Handler[]>();
    terminated = false;
    filename: string;
    options: unknown;
    constructor(filename: string, options: unknown) {
      this.filename = filename;
      this.options = options;
      FakeWorker.instances.push(this);
    }
    on(event: string, handler: Handler) {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
      return this;
    }
    terminate() {
      this.terminated = true;
      return Promise.resolve(0);
    }
    emit(event: string, value?: unknown) {
      for (const handler of this.handlers.get(event) ?? []) handler(value);
    }
  }
  return { FakeWorker, instances: FakeWorker.instances };
});

vi.mock("node:worker_threads", () => ({
  Worker: workerMock.FakeWorker,
  default: { Worker: workerMock.FakeWorker },
}));

// @ts-expect-error - 后端 JS 模块无类型声明
const db = await import("../../../server/database.js");
// @ts-expect-error - 同上
const rag = await import("../../../server/rag-builder.js");

const ENG = "Xenova/bge-small-zh-v1.5";  // 2026-12-10 退回的默认引擎

function seed(id: string, chapterCount = 1) {
  db.insertNovel({
    id,
    title: `book ${id}`,
    author: "tester",
    fileName: "book.txt",
    fileFormat: "txt",
    totalChars: 1000,
    chapterCount,
    createdAt: 1,
    updatedAt: 1,
  });
  db.insertChapters(
    Array.from({ length: chapterCount }, (_, i) => ({
      id: `${id}-c${i}`,
      novelId: id,
      index: i,
      title: `chapter ${i + 1}`,
      content: `chapter body ${i + 1} with enough text`,
      startOffset: 0,
      endOffset: 10,
    })),
  );
}

function seedReady(id: string, fingerprint: string) {
  db.db
    .prepare(
      "INSERT OR REPLACE INTO rag_indices (novel_id, engine, status, chunks_json, chunk_count, dim, source_fingerprint) VALUES (?, ?, 'ready', ?, ?, ?, ?)",
    )
    .run(id, ENG, "[]", 0, 0, fingerprint);
}

async function waitFor(predicate: () => boolean, ms = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > ms) throw new Error("等待超时（判据前置条件没发生）");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const lastWorker = () => workerMock.instances[workerMock.instances.length - 1];
const dbRow = (id: string, engine = ENG) =>
  db.db.prepare("SELECT * FROM rag_indices WHERE novel_id = ? AND engine = ?").get(id, engine);

beforeEach(() => {
  workerMock.instances.length = 0;
  db.db.exec("DELETE FROM rag_indices; DELETE FROM chapters; DELETE FROM novels;");
  rag.setPerChunkTimeout(400);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("超时配置与章节指纹", () => {
  it("perChunk 默认 400ms，setter 夹在 50..10000，非法值回落 400", () => {
    expect(rag.getTimeoutConfig().perChunkMs).toBe(400);
    expect(rag.setPerChunkTimeout(1)).toBe(50);
    expect(rag.setPerChunkTimeout(999999)).toBe(10000);
    expect(rag.setPerChunkTimeout("nope")).toBe(400);
    expect(rag.getTimeoutConfig().minMs).toBe(10 * 60 * 1000);
    expect(rag.getTimeoutConfig().maxMs).toBe(120 * 60 * 1000);
  });

  it("指纹＝章节数:正文字数:标题字数（一条 SQL 算，不搬正文进内存）", () => {
    seed("fp", 2);
    expect(rag.chapterFingerprint("fp")).toBe("2:62:18");
    expect(rag.chapterFingerprint("no-such")).toBe("0:0:0");
  });
});

describe("buildIndex 入口：ready／指纹失效／队列", () => {
  it("已 ready 且指纹没变 ⇒ 直接回 ready，不排新任务", () => {
    seed("ready", 1);
    seedReady("ready", rag.chapterFingerprint("ready"));
    const r = rag.buildIndex("ready", ENG);
    expect(r.status).toBe("ready");
    expect(workerMock.instances).toHaveLength(0);
  });

  it("指纹变了 ⇒ 旧索引作废，重新入队并用新指纹落库", async () => {
    seed("stale", 1);
    seedReady("stale", "old-fingerprint");
    const queued = rag.buildIndex("stale", ENG);
    expect(queued.status).toBe("queued");
    expect(workerMock.instances).toHaveLength(1);

    lastWorker().emit("message", { type: "done", vectors: [[1, 2, 3]] });
    await waitFor(() => rag.getProgress("stale", ENG).status === "ready");
    const row = dbRow("stale");
    expect(row.source_fingerprint).toBe(rag.chapterFingerprint("stale"));
    expect(row.status).toBe("ready");
  });

  it("同一本正在跑时再点：回 building／不新开 Worker；别的书排队的再点走 queue 去重", async () => {
    seed("running", 1);
    seed("waiting", 1);
    rag.buildIndex("running", ENG);
    const firstWaiting = rag.buildIndex("waiting", ENG);
    expect(firstWaiting.status).toBe("queued");
    expect(firstWaiting.queuePosition).toBe(2);
    const duplicate = rag.buildIndex("waiting", ENG);
    expect(duplicate.status).toBe("queued");
    expect(duplicate.queuePosition).toBe(2);
    expect(workerMock.instances).toHaveLength(1);
    const again = rag.buildIndex("running", ENG);
    expect(again.status).toBe("building");

    lastWorker().emit("message", { type: "done", vectors: [[1, 2, 3]] });
    await waitFor(() => workerMock.instances.length === 2);
    lastWorker().emit("message", { type: "done", vectors: [[1, 2, 3]] });
    await waitFor(() => rag.getProgress("waiting", ENG).status === "ready");
    await waitFor(() => rag.getQueueLength() === 0);
  });

  it("没有章节 ⇒ 任务落 error，队列继续跑（不把 running 卡死）", async () => {
    rag.buildIndex("empty", ENG);
    await waitFor(() => rag.getProgress("empty", ENG).status === "error");
    expect(rag.getProgress("empty", ENG).error).toContain("No chapters found");
    expect(rag.getQueueLength()).toBe(0);
  });
});

describe("_doBuild 与 Worker 三态", () => {
  it("downloading／encoding／done 三段状态都上屏，成功落 ready＋向量字节＋章节块", async () => {
    seed("ok", 2);
    rag.buildIndex("ok", ENG);
    const w = lastWorker();
    w.emit("message", { type: "downloading", model: "Xenova/bge" });
    expect(rag.getProgress("ok", ENG).status).toBe("downloading");
    w.emit("message", { type: "progress", current: 1, total: 2 });
    expect(rag.getProgress("ok", ENG)).toMatchObject({ status: "encoding", current: 1, total: 2 });

    w.emit("message", {
      type: "done",
      vectors: [
        [1, 2, 3],
        [4, 5, 6],
      ],
    });
    await waitFor(() => rag.getProgress("ok", ENG).status === "ready");

    const row = dbRow("ok");
    expect(row).toMatchObject({ status: "ready", dim: 3, chunk_count: 2 });
    expect(row.vectors_blob.length).toBe(2 * 3 * 4);
    expect(JSON.parse(row.chunks_json)).toHaveLength(2);
    expect(JSON.parse(row.chunks_json)[0].content).toContain("chapter 1");
    expect(w.terminated).toBe(true);
    expect(rag.getIndexData("ok", ENG)).toMatchObject({ dim: 3, chunk_count: 2 });
    const all = rag.getAllStatuses(["ok", "none"]);
    expect(all.ok[ENG].status).toBe("ready");
    expect(all.none).toEqual({});
    expect(rag.getStatuses(["ok", "none"])).toEqual({
      ok: expect.objectContaining({ status: "ready", chunkCount: 2 }),
      none: { status: "none" },
    });
  });

  it("R6G-02：书 id 撞前缀（a vs a-b）⇒ getAllStatuses 不许把 a-b 的在跑条目反解成 a 的幻影引擎", async () => {
    seed("a", 1);
    seed("a-b", 1);
    rag.buildIndex("a-b", ENG); // buildProgress 里只有 "a-b-<engine>" 一条在跑
    try {
      const all = rag.getAllStatuses(["a"]);
      expect(Object.keys(all.a), "幻影引擎条目不许挂到别的书的状态面板").toEqual([]);
    } finally {
      // 排水：把这条在跑任务喂完，别占着模块级队列污染后续用例（断言红了也要排）
      lastWorker().emit("message", { type: "done", vectors: [[1, 2, 3]] });
      await waitFor(() => rag.getQueueLength() === 0);
    }
  });

  it("worker 回 error ⇒ 状态落 error、错误原文进库", async () => {
    seed("werr", 1);
    rag.buildIndex("werr", ENG);
    lastWorker().emit("message", { type: "error", error: "模型炸了" });
    await waitFor(() => rag.getProgress("werr", ENG).status === "error");
    expect(dbRow("werr")).toMatchObject({ status: "error", error_msg: "模型炸了" });
    expect(lastWorker().terminated).toBe(true);
  });

  it("worker 异常退出（exit code≠0）⇒ 落 error，不许一直 building", async () => {
    seed("wexit", 1);
    rag.buildIndex("wexit", ENG);
    lastWorker().emit("exit", 2);
    await waitFor(() => rag.getProgress("wexit", ENG).status === "error");
    expect(rag.getProgress("wexit", ENG).error).toContain("Worker 异常退出 (code 2)");
  });

  it("向量数/维度不完整 ⇒ 不写 ready，落 error", async () => {
    seed("badvec", 2);
    rag.buildIndex("badvec", ENG);
    lastWorker().emit("message", { type: "done", vectors: [[1, 2, 3]] });
    await waitFor(() => rag.getProgress("badvec", ENG).status === "error");
    expect(rag.getProgress("badvec", ENG).error).toContain("索引结果不完整");
    expect(dbRow("badvec")).toMatchObject({ status: "error", dim: 0 });
  });

  it("编码超时 ⇒ terminate + 落 error（10 分钟下限）", async () => {
    seed("slow", 1);
    vi.useFakeTimers();
    rag.buildIndex("slow", ENG);
    const w = lastWorker();
    await vi.advanceTimersByTimeAsync(600_001);
    await Promise.resolve();
    expect(w.terminated).toBe(true);
    expect(rag.getProgress("slow", ENG).status).toBe("error");
    expect(rag.getProgress("slow", ENG).error).toContain("编码超时");
  });
});

describe("队列上限", () => {
  it("1 个在跑＋9 个排队 ⇒ 第 11 个回 busy，不无限收", () => {
    for (let i = 0; i < 11; i++) seed(`q${i}`, 1);
    for (let i = 0; i < 10; i++) expect(rag.buildIndex(`q${i}`, ENG).status).toBe("queued");
    expect(rag.getQueueLength()).toBe(10);
    expect(rag.buildIndex("q10", ENG)).toMatchObject({ status: "busy" });
  });

  it("指纹失效＋队满 ⇒ 回 busy 且旧 ready 行保留（不许先删后拒——R6G-01）", () => {
    for (let i = 0; i < 11; i++) seed(`busy${i}`, 1);
    for (let i = 0; i < 10; i++) rag.buildIndex(`busy${i}`, ENG);
    expect(rag.getQueueLength()).toBe(10);
    seed("victim", 1);
    seedReady("victim", "old-fingerprint");
    const r = rag.buildIndex("victim", ENG);
    expect(r.status).toBe("busy");
    // 拒单不许顺手毁掉还在服役的旧索引：busy 只说明"现在排不进"，
    // 旧向量要一直撑到重建真正接单为止，否则这本书的查询当场 404。
    expect(dbRow("victim")?.status).toBe("ready");
    expect(dbRow("victim")?.source_fingerprint).toBe("old-fingerprint");
  });
});

// 第八轮 P2：书架 5s 轮询的三个状态读通道曾对每本 ready 书跑 COUNT+SUM(LENGTH(content))
// 全文扫描，书架越大每轮越重。正文只随上传变（re-upload 必 bump novels.updated_at）——
// 指纹按 (novel_id, updated_at) memo，失效键命中才重算。
describe("第八轮 P2：chapterFingerprint 按 (novel_id, updated_at) memo", () => {
  it("同一本书连续两次读状态 ⇒ 第二次零条正文聚合 SQL；正文＋updated_at 变 ⇒ 指纹跟新", () => {
    seed("fp-n1", 3);
    db.db.prepare(
      "INSERT INTO rag_indices (novel_id, engine, status, chunk_count, source_fingerprint, build_time, dim) VALUES (?, ?, 'ready', 3, 'fp-old', 1, 2)",
    ).run("fp-n1", ENG);

    const spy = vi.spyOn(db.db, "prepare");
    const heavy = () => spy.mock.calls.filter(([sql]) => String(sql).includes("SUM(LENGTH(content))")).length;
    rag.getAllStatuses(["fp-n1"]);
    const afterFirst = heavy();
    rag.getAllStatuses(["fp-n1"]);
    expect(heavy() - afterFirst, "第二次读状态不得再扫正文（书架 5s 轮询每轮都扫＝书架越大越卡）").toBe(0);
    spy.mockRestore();

    const fpBefore = rag.chapterFingerprint("fp-n1");
    db.db.prepare("UPDATE chapters SET content = content || '更' WHERE novel_id = ?").run("fp-n1");
    db.db.prepare("UPDATE novels SET updated_at = updated_at + 1 WHERE id = ?").run("fp-n1");
    expect(rag.chapterFingerprint("fp-n1"), "正文真变了（重传腿 bump updated_at）⇒ memo 必须失效重算").not.toBe(fpBefore);
  });
});
