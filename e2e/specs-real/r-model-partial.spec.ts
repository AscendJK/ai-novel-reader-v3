/**
 * C1（原 R3-19(a) 那一格）：上游回的字节比 `minSize` 还少时，下载器必须**当场把残缺文件删掉**。
 *
 * 为什么只能造假上游：真镜像要么给整份、要么 404，不会"回 200 却一个字节都不给"。
 * 做法：本机起一只 stub 当**第一顺位镜像**（runner 把 `HF_MIRROR` 指到它，`preflight.ts` 是
 * `env: { ...process.env }`，所以会透给 bench server），它对任何路径回 `200` + `Content-Length: 0`；
 * 请求的路径取一只镜像上**没有**的名字，于是这一串必然发生：
 * stub 零字节 → `tts-download.mjs` 那句「下载的文件太小 (0 字节)」→ 后面两只真镜像 404 →
 * 全败 → `rag.js` 回 502（`rag.js:499` 那句实话）。
 *
 * 钉两件事：① 缓存目录里**不许留下这次请求的任何残渣**——`minSize` 那一支的删除在 try/finally **之外**
 * （`tts-download.mjs`），正是 R3-19(a) 修的地方；② 回包是 502 且带后端自己那句实话
 * （不是把 `fetch failed` 甩给用户）。
 *
 * **判别力边界（下刀量到的，如实记）**：这条链上有**两处**删除——下载器自己那一支，
 * 以及 `rag.js` 失败分支里的 `fs.unlinkSync(tmpPath)`（`rag.js:468`）。所以**只摘掉下载器那一处，
 * 这条判据不会翻红**（2026-10-13 深夜实测：包内只摘 `tts-download` 的那一行，`1 passed` 照旧）。
 * 它翻红要同时摘掉两处（刀 `MUT-C1-2`，见提交正文）。也就是说这一格量的是"整条链不留残渣"，
 * **不是**单独钉下载器那一行的自清——那一行的单独判别力在单测层（`tts-download` 的用例）。
 * 另一条边界：失败时留下的是 `${cachePath}.tmp-<pid>-<ts>-<rand>`（`rag.js:434`），
 * 缓存路径本身只在成功 rename 时出现，所以断言必须扫**目录里的兄弟文件**，只看 cachePath 是空判。
 *
 * 口径上的两笔如实记：① 这一档**必须单独跑**（`HF_MIRROR` 指到 stub 之后，同一次 preflight 起的
 * server 上任何 model-proxy 请求都会先撞 stub，R-C1 那种"真下载"判据会因此假红）；② 用的是
 * "零字节"这一形（`rag.js` 给这只下载器传的 `minSize` 是 1，`received < 1` 即零字节），
 * 不是"回 22MB 的一半"——后者要造带 Content-Length 的假上游，今天没有真镜像这么回过。
 */
import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { DATA_DIR, ORIGIN } from "./fixtures";

/** 与 runner 脚本里 `HF_MIRROR` 的值必须一致：preflight 起 server 那一刻就定死了 */
const STUB_PORT = 5398;
const SUB_PATH = "Xenova/bge-small-zh-v1.5/resolve/main/onnx/anr-c1-not-on-mirrors.onnx";
const ONNX_DIR = path.join(DATA_DIR, "models-cache", "Xenova", "bge-small-zh-v1.5", "onnx");
const BASENAME = "anr-c1-not-on-mirrors.onnx";

/** 这一跑留下的任何残渣：缓存路径本身、以及它那只 `.tmp-*` 兄弟 */
function leftovers(): string[] {
  if (!existsSync(ONNX_DIR)) return [];
  return readdirSync(ONNX_DIR).filter((n) => n.includes(BASENAME));
}

let stub: Server | undefined;
let hits = 0;

// 整档跑（`npm run e2e:real`）不带 HF_MIRROR：那一刻假上游根本不是第一顺位镜像，跑了也没意义，
// 而且 hits 会是 0 ⇒ 判据假红。所以这里显式跳过（列表里看得见，不是静默少一条）。
// 单独跑用 `E:/ClaudeCode/anr-e2e-real/c1-partial-1013.sh`（它导出 HF_MIRROR）。
test.skip(!process.env.HF_MIRROR, "这一档要 HF_MIRROR 指到假上游，见文件头「口径」那一段");

test.beforeAll(async () => {
  stub = createServer((_req, res) => {
    hits++;
    res.writeHead(200, { "Content-Length": "0" });
    res.end();
  });
  await new Promise<void>((ok, bad) => {
    stub!.once("error", bad);
    stub!.listen(STUB_PORT, "127.0.0.1", ok);
  });
});

test.afterAll(async () => {
  await new Promise<void>((done) => {
    if (!stub) return done();
    stub.close(() => done());
  });
});

test("C1 上游只回零字节：残缺文件当场删掉，回包是 502 且带后端那句实话", async ({ request }) => {
  expect(leftovers(), "前置：这一跑开始前缓存目录里不该有这只文件的任何残渣").toEqual([]);

  const r = await request.get(`${ORIGIN}/api/rag/model-proxy/${SUB_PATH}`);
  expect(r.status()).toBe(502);

  const body = (await r.json()) as { error?: string; detail?: string };
  expect(body.error ?? "", "回包要带后端自己那句实话").toContain("模型没下载下来");
  expect(hits, "假上游一次都没被命中 ⇒ 这一跑量的不是它（HF_MIRROR 没生效？）").toBeGreaterThan(0);
  expect(leftovers(), "残缺文件（含 `.tmp-*` 那只）必须当场删掉，不许留在缓存里当有效文件").toEqual([]);
});
