/**
 * BM25 字面检索 + RRF 融合的判据（2026-12-10 加混合检索时立的）。
 *
 * 为什么值得单独立一条：混合检索的收益全靠这两段纯函数，而它们错了**谁都不会报错**——
 * 检索照样返回结果，只是排得不对，界面上看不出来（用户只会觉得"搜得不准"）。
 * 所以把"切分对不对、打分单不单调、融合会不会把好结果压下去"逐条钉死。
 *
 * 刀账（每刀改 `src/rag/bm25.ts`，改完立刻还原并核 sha256）：
 * - BM1 把 bigram 切成单字（`cjkRun[i] + cjkRun[i+1]` → `cjkRun[i]`）⇒ BM2、BM3 红。
 * - BM2 把 IDF 的 `+1` 平滑摘掉（改成 `Math.log((n-df+0.5)/(df+0.5))`）⇒ BM4 红（df 大的词变负贡献）。
 * - BM3 把 RRF 的 `1/(k+r+1)` 改成 `k/(r+1)` ⇒ BM6 红（头部权重过大，融合不再保守）。
 */
import { describe, it, expect } from "vitest";
import { tokenize, Bm25Index, fuseRrf } from "../bm25";

describe("tokenize：中文 bigram + 英文数字串", () => {
  it("BM1 连续汉字切成相邻二元组（生造词也能被字面命中）", () => {
    // "青竹蜂云剑" → 青竹/竹蜂/蜂云/云剑 —— 词表里没有这个词也能匹配
    expect(tokenize("青竹蜂云剑")).toEqual(["青竹", "竹蜂", "蜂云", "云剑"]);
  });

  it("BM2 单个汉字保留单字（不产出空 bigram）", () => {
    expect(tokenize("剑")).toEqual(["剑"]);
  });

  it("BM3 英文与数字按连续串切、小写化；标点空白当分隔", () => {
    // 注意「韩立」是 2 个汉字 ⇒ 只产出 1 个 bigram，不会额外产出单字
    expect(tokenize("韩立 level 9，到了！")).toEqual(["韩立", "level", "9", "到了"]);
  });

  it("纯标点/空白切不出词（调用方据此跳过字面腿）", () => {
    expect(tokenize("，。！？ \n\t")).toEqual([]);
  });
});

describe("Bm25Index：打分与排序", () => {
  const docs = [
    "韩立在虚天殿里得到了一只玉瓶",           // 0：命中"虚天"
    "拍卖会上众人竞价争夺一件上古灵宝",       // 1：无关
    "银月是韩立体内的器灵，唤他作主人",       // 2：命中"银月"、"韩立"
    "洛阳城下的雪落了三天",                   // 3：无关
    "虚天殿的入口藏在万宝阁深处",             // 4：命中"虚天"
  ];

  it("BM4 查询词命中的块必须排在没命中的前面，且无关块不出现", () => {
    const idx = Bm25Index.build(docs)!;
    expect(idx).not.toBeNull();
    const hits = idx.search("虚天殿");
    expect(hits.length).toBeGreaterThan(0);
    // 只该召回含"虚天"的那两块
    expect(new Set(hits.map((h) => h.index))).toEqual(new Set([0, 4]));
    // 分数降序
    for (let i = 1; i < hits.length; i++) expect(hits[i - 1].score).toBeGreaterThanOrEqual(hits[i].score);
  });

  it("BM5 更常见的词权重更低（IDF 生效）：两块都含「韩立」时，含「器灵」那块更靠前", () => {
    const idx = Bm25Index.build(docs)!;
    const hits = idx.search("韩立 器灵");
    // 2 号块同时含两者；0 号块只含"韩立"（"韩立在虚天殿"）
    const order = hits.map((h) => h.index);
    expect(order.indexOf(2)).toBeLessThan(order.indexOf(0));
  });

  it("BM6 一个词都没命中时返回空数组（调用方据此退化为纯向量）", () => {
    const idx = Bm25Index.build(docs)!;
    expect(idx.search("完全无关的查询词")).toEqual([]);
  });

  it("BM7 limit 生效，且顺序与不传 limit 时一致", () => {
    const idx = Bm25Index.build(docs)!;
    const all = idx.search("韩立 虚天 银月");
    const top2 = idx.search("韩立 虚天 银月", { limit: 2 });
    expect(top2).toHaveLength(Math.min(2, all.length));
    expect(top2.map((h) => h.index)).toEqual(all.slice(0, 2).map((h) => h.index));
  });

  it("BM8 块数超上限时拒绝建索引（返回 null，检索退化为纯向量）", () => {
    const many = Array.from({ length: Bm25Index.MAX_CHUNKS + 1 }, () => "内容");
    expect(Bm25Index.build(many)).toBeNull();
  });

  it("BM9 空语料返回 null（不建空索引）", () => {
    expect(Bm25Index.build([])).toBeNull();
  });
});

describe("fuseRrf：倒数排名融合", () => {
  const listA = [{ index: 1, score: 0.9 }, { index: 2, score: 0.5 }, { index: 3, score: 0.4 }];
  const listB = [{ index: 3, score: 20 }, { index: 1, score: 10 }, { index: 4, score: 5 }];

  it("BM10 两路都排第一的块必须最靠前", () => {
    const listBoth = [{ index: 7, score: 0.9 }, { index: 8, score: 0.5 }];
    const listBoth2 = [{ index: 7, score: 99 }, { index: 9, score: 50 }];
    const fused = fuseRrf([listBoth, listBoth2]);
    expect(fused[0].index).toBe(7);
  });

  it("BM11 只看排名不看分数：把 B 路分数放大 1000 倍，融合结果不变", () => {
    const scaled = listB.map((h) => ({ ...h, score: h.score * 1000 }));
    expect(fuseRrf([listA, listB]).map((h) => h.index)).toEqual(fuseRrf([listA, scaled]).map((h) => h.index));
  });

  it("BM12 融合分随排名严格递减（保证界面上「相关度」与顺序单调）", () => {
    const fused = fuseRrf([listA, listB]);
    for (let i = 1; i < fused.length; i++) expect(fused[i - 1].score).toBeGreaterThan(fused[i].score);
  });

  it("BM13 limit 生效", () => {
    expect(fuseRrf([listA, listB], { limit: 2 })).toHaveLength(2);
  });

  it("BM14 空输入返回空（不炸）", () => {
    expect(fuseRrf([[], []])).toEqual([]);
  });
});
