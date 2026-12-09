/**
 * BM25 字面检索（中文小说专用切分）+ RRF 融合（2026-12-10）
 *
 * 为什么要它：现在的检索只有**稠密向量**一条腿（bge-small，512 维）。它在语义改述上不错，
 * 但对小说里的**生造词/人名/功法名/地名**（"青竹蜂云剑""虚天殿""银月"）几乎无感——
 * 这些词不在模型词表里，只能靠字面命中。BM25 正好补这条腿。
 *
 * 切分为什么用**字符 bigram** 而不是分词：
 *  · 不需要词典、不联网、对生造词天然鲁棒（"青竹蜂云剑" → 青竹/竹蜂/蜂云/云剑）
 *  · 中文单字歧义太大（"的""了"），bigram 已经足够区分
 *  · 英文/数字按连续字母数字串切，小写化
 *
 * 为什么在**客户端**建索引：索引正文（chunks）本来就随向量一起下发并缓存在 IndexedDB 里，
 * 从这里推导 BM25 倒排表**不需要改服务端、也不需要重建已有索引**——纯本地、零迁移。
 *
 * 融合为什么用 RRF（Reciprocal Rank Fusion）而不是分数加权：
 * 余弦相似度（≈0.3~0.9）与 BM25（0~几十）量纲差太远，归一化本身就要调参；
 * RRF 只看**排名**，天然免疫量纲，且对"某一路给了个离谱高分"不敏感。
 */

/** 单条命中：原始下标 + 分数 */
export interface RankedHit {
  index: number;
  score: number;
}

/** CJK 字符区间（含扩展 A 与兼容区），够覆盖中文小说 */
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
/** 拉丁字母 / 数字（英文人名、数字章节号） */
const ALNUM = /[0-9a-zA-Z]/;

/**
 * 把文本切成检索词：中文按**字符 bigram**（单字成串时保留单字），
 * 英文数字按连续串（小写）。标点、空白一律当分隔符丢掉。
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  let cjkRun: string[] = [];
  let alnumRun: string[] = [];

  const flushCjk = () => {
    if (cjkRun.length === 1) out.push(cjkRun[0]);
    else for (let i = 0; i + 1 < cjkRun.length; i++) out.push(cjkRun[i] + cjkRun[i + 1]);
    cjkRun = [];
  };
  const flushAlnum = () => {
    if (alnumRun.length > 0) out.push(alnumRun.join("").toLowerCase());
    alnumRun = [];
  };

  for (const ch of text) {
    if (CJK.test(ch)) {
      flushAlnum();
      cjkRun.push(ch);
    } else if (ALNUM.test(ch)) {
      flushCjk();
      alnumRun.push(ch);
    } else {
      flushCjk();
      flushAlnum();
    }
  }
  flushCjk();
  flushAlnum();
  return out;
}

/** 倒排表：term → [[chunkIndex, tf], ...] */
type Postings = Map<string, Array<[number, number]>>;

export interface Bm25Options {
  /** 词频饱和参数，默认 1.2（BM25 常用取值） */
  k1?: number;
  /** 长度归一强度，默认 0.75（BM25 常用取值） */
  b?: number;
  /**
   * **细粒度检索单元**（字符数）。给了就把每个 chunk 再切成这么长的片段去建倒排表，
   * 命中后再映射回它所属的 chunk（"小块匹配、大块返回"）。
   *
   * 为什么只用在字面腿上：实验 C 实测过**向量腿**越小的块越差（150字 50% → 300字 56% → 500字 67%，
   * bge-small·mean），所以向量仍按 500 字一块；而字面匹配恰恰相反——一个 500 字块里
   * 夹着"青竹蜂云剑"这五个字，信号会被同块其他内容稀释，切成 150 字后密度高得多。
   *
   * 不传＝不切（单元就是 chunk 本身，行为与加这个参数前完全一致）。
   */
  fineUnitChars?: number;
  /**
   * 单元分 → 块分的聚合方式（只在切了细单元时有意义）：
   *  · `"sum"`（默认）：块分 = 各单元分之和 —— 保留"命中词出现得多"这层信息
   *  · `"max"`：块分 = 最好的那个单元 —— 避免常见词在多个单元里累加、把稀有词的贡献淹掉
   *  · `"avg"`：按单元数取平均 —— 长度归一更彻底
   *
   * 2026-12-10 实测（真小说 400 块 / 10 道专有名词题）：`sum` 把字面题 top-1 从
   * 块级单元的 70% 拉到 **40%**——正是"常见 bigram 在多单元累加"这个偏差。故默认给 max。
   */
  aggregate?: "sum" | "max" | "avg";
}

/**
 * BM25 索引。构造时一次性把全部 chunk 切开建倒排表；之后查询只走倒排表。
 *
 * 内存上的实话：倒排表大小与"不同 bigram 数 × 出现它的块数"成正比。
 * 一本 3000 块的书大约几十 MB 量级；`search()` 对超大索引会拒绝构建（见 MAX_CHUNKS），
 * 退化为纯向量检索——宁可少一条腿，也不要把浏览器撑爆。
 */
export class Bm25Index {
  /** 超过这个块数就不建 BM25（倒排表会过大，收益不值这个内存） */
  static readonly MAX_CHUNKS = 20000;

  private postings: Postings = new Map();
  private lengths: number[] = [];
  private avgLen = 0;
  /** 检索单元 → 它所属的 chunk 下标（不切细单元时就是恒等映射） */
  private unitParent: number[] = [];
  /** 检索单元总数（＝ lengths.length；不切细时等于 chunk 数） */
  private unitCount = 0;
  private readonly n: number;
  private readonly k1: number;
  private readonly b: number;
  private readonly aggregate: "sum" | "max" | "avg";

  private constructor(n: number, opts?: Bm25Options) {
    this.n = n;
    this.k1 = opts?.k1 ?? 1.2;
    this.b = opts?.b ?? 0.75;
    this.aggregate = opts?.aggregate ?? "max";
  }

  /**
   * 从正文块建索引；块数超上限返回 null（调用方退化为纯向量）。
   *
   * 给了 `fineUnitChars` 就把每个块再切成等长片段当**检索单元**，每个单元记住自己的父块；
   * 查询时单元打分 → 按父块求和 → 回到 chunk 粒度。这就是「小块匹配、大块返回」——
   * 精度来自单元更短（长度归一的惩罚更轻、词密度更高），返回给用户的仍是完整 chunk。
   */
  static build(texts: string[], opts?: Bm25Options): Bm25Index | null {
    if (texts.length === 0) return null;
    if (texts.length > Bm25Index.MAX_CHUNKS) return null;

    const idx = new Bm25Index(texts.length, opts);
    const fine = opts?.fineUnitChars ?? 0;

    // 先把"检索单元"展开：单元文本 + 父块下标
    const units: Array<{ text: string; parent: number }> = [];
    for (let i = 0; i < texts.length; i++) {
      const t = texts[i];
      if (fine > 0 && t.length > fine) {
        for (let s = 0; s < t.length; s += fine) {
          units.push({ text: t.slice(s, s + fine), parent: i });
        }
      } else {
        units.push({ text: t, parent: i });
      }
    }

    idx.unitCount = units.length;
    idx.unitParent = units.map((u) => u.parent);
    idx.lengths = new Array(units.length).fill(0);

    for (let u = 0; u < units.length; u++) {
      const toks = tokenize(units[u].text);
      idx.lengths[u] = toks.length;
      // 同一单元内累计 tf
      const tf = new Map<string, number>();
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const [t, c] of tf) {
        let arr = idx.postings.get(t);
        if (!arr) { arr = []; idx.postings.set(t, arr); }
        arr.push([u, c]);
      }
    }
    const total = idx.lengths.reduce((s, x) => s + x, 0);
    idx.avgLen = units.length > 0 ? total / units.length : 0;
    return idx;
  }

  /** 索引里有多少个不同的词（诊断用） */
  get termCount(): number { return this.postings.size; }
  /** 建索引时看到的 chunk 数 */
  get chunkCount(): number { return this.n; }
  /** 检索单元数（切了细单元时大于 chunk 数） */
  get unitTotal(): number { return this.unitCount; }
  /** 平均单元长度（token 数） */
  get averageLength(): number { return this.avgLen; }

  /**
   * 打分：单元级 BM25 → 按父块求和 → 返回 **chunk 级**命中（降序）。
   *
   * 为什么按父块**求和**而不是取最大：命中词在同一个块里出现得越多，这块越可能是
   * 用户要找的那段——求和保留了这层信息；取最大会把"出现三次"和"出现一次"抹平。
   */
  search(query: string, opts?: { limit?: number }): RankedHit[] {
    const qToks = tokenize(query);
    if (qToks.length === 0) return [];

    // 查询词去重：同一个 bigram 在问题里出现两次不该算两遍（BM25 的查询侧惯例）
    const uniq = [...new Set(qToks)];
    const unitScores = new Float64Array(this.unitCount);
    const touchedUnits: number[] = [];

    for (const term of uniq) {
      const arr = this.postings.get(term);
      if (!arr) continue;
      const df = arr.length;
      // IDF：加 1 的平滑式，保证恒正（df 再大也不会把该项变成负贡献）
      const idf = Math.log(1 + (this.unitCount - df + 0.5) / (df + 0.5));
      for (const [ui, tf] of arr) {
        if (unitScores[ui] === 0) touchedUnits.push(ui);
        const dl = this.lengths[ui] || 1;
        const denom = tf + this.k1 * (1 - this.b + (this.b * dl) / (this.avgLen || 1));
        unitScores[ui] += idf * ((tf * (this.k1 + 1)) / denom);
      }
    }

    // 单元级 → chunk 级（按 aggregate 聚合；默认 max，见 Bm25Options.aggregate 的实测说明）
    const chunkScores = new Map<number, number>();
    const chunkUnits = new Map<number, number>();
    for (const ui of touchedUnits) {
      const parent = this.unitParent[ui];
      const s = unitScores[ui];
      const prev = chunkScores.get(parent);
      if (prev === undefined) chunkScores.set(parent, s);
      else if (this.aggregate === "sum" || this.aggregate === "avg") chunkScores.set(parent, prev + s);
      else chunkScores.set(parent, Math.max(prev, s));
      chunkUnits.set(parent, (chunkUnits.get(parent) ?? 0) + 1);
    }
    if (this.aggregate === "avg") {
      for (const [parent, sum] of chunkScores) {
        chunkScores.set(parent, sum / Math.max(1, chunkUnits.get(parent) ?? 1));
      }
    }

    const hits = [...chunkScores.entries()].map(([index, score]) => ({ index, score }));
    hits.sort((a, b) => b.score - a.score || a.index - b.index);
    return opts?.limit ? hits.slice(0, opts.limit) : hits;
  }
}

/**
 * RRF（Reciprocal Rank Fusion）融合多路排名。
 *
 * 对每个候选块：`score = Σ_路 1/(k + 该路排名)`，排名从 1 起；某路没召回就不计。
 * k 默认 60（原论文取值），越大越"平权"，越小越突出头部。
 */
export function fuseRrf(
  lists: RankedHit[][],
  opts?: { k?: number; limit?: number }
): RankedHit[] {
  const k = opts?.k ?? 60;
  const fused = new Map<number, number>();
  for (const list of lists) {
    for (let r = 0; r < list.length; r++) {
      const { index } = list[r];
      fused.set(index, (fused.get(index) ?? 0) + 1 / (k + r + 1));
    }
  }
  const out = [...fused.entries()].map(([index, score]) => ({ index, score }));
  out.sort((a, b) => b.score - a.score || a.index - b.index);
  return opts?.limit ? out.slice(0, opts.limit) : out;
}
