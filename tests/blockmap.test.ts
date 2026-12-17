import { register } from "node:module";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";

/*
 * electron/ 内部互引不写 .ts 扩展名，Node 直跑却要求扩展名；
 * 解析兜底在 tests/hooks.mjs（register 直传 hooks 对象在这版 Node 上不认）。
 */
register("./hooks.mjs", import.meta.url);

/* register 之后才能动态引入被测链（顶层静态 import 会抢在兜底生效前解析）。 */
const { parseBlockMapGz, planDifferential } = await import("../electron/pure/blockmap.ts");

/** 构造 blockmap 原始 JSON 再 gzip，走 parseBlockMapGz 的完整入口。 */
function mapFile(checksums: string[], sizes: number[], offset = 0): Uint8Array {
  return gzipSync(JSON.stringify({ version: "2", files: [{ name: "file", offset, checksums, sizes }] }));
}

/** 直接手造 ParsedBlockMap 结构，专供 planDifferential 用。 */
function mkMap(sizes: number[], checksums?: string[]) {
  let offset = 0;
  const blocks = sizes.map((size, i) => {
    const b = { checksum: checksums?.[i] ?? "c" + i, offset, size };
    offset += size;
    return b;
  });
  return { blocks, totalSize: offset };
}

test("parse: 合法 v2 解析出块偏移与总大小", () => {
  const map = parseBlockMapGz(mapFile(["a", "b", "c"], [100, 200, 300]));
  assert.equal(map.totalSize, 600);
  assert.deepEqual(map.blocks.map((b: { offset: number }) => b.offset), [0, 100, 300]);
  assert.deepEqual(map.blocks.map((b: { size: number }) => b.size), [100, 200, 300]);
  assert.deepEqual(map.blocks.map((b: { checksum: string }) => b.checksum), ["a", "b", "c"]);
});

test("parse: file.offset 非零按声明起算", () => {
  const map = parseBlockMapGz(mapFile(["a", "b"], [10, 20], 500));
  assert.equal(map.totalSize, 30);
  assert.deepEqual(map.blocks.map((b: { offset: number }) => b.offset), [500, 510]);
});

test("parse: 非 gzip 数据抛错", () => {
  assert.throws(() => parseBlockMapGz(new TextEncoder().encode("not gzip at all")));
});

test("parse: 版本不是 2 抛不支持", () => {
  assert.throws(() => parseBlockMapGz(gzipSync(JSON.stringify({ version: "1", files: [{ name: "f", checksums: [], sizes: [] }] }))), /不支持/);
});

test("parse: files 缺块数据抛结构不完整", () => {
  assert.throws(() => parseBlockMapGz(gzipSync(JSON.stringify({ version: "2", files: [] }))), /结构不完整/);
  assert.throws(() => parseBlockMapGz(mapFile(["a"], [1, 2])), /结构不完整/);
});

test("parse: 块大小非法抛错", () => {
  assert.throws(() => parseBlockMapGz(mapFile(["a"], [0])), /大小非法/);
  assert.throws(() => parseBlockMapGz(mapFile(["a"], [1.5])), /大小非法/);
});

test("parse: 空摘要抛错", () => {
  assert.throws(() => parseBlockMapGz(mapFile([""], [10])), /摘要非法/);
});

test("plan: 摘要相同大小相同本地复用", () => {
  const plan = planDifferential(mkMap([100, 200], ["a", "b"]), mkMap([100, 300], ["a", "x"]));
  assert.equal(plan.copy.length, 1);
  assert.deepEqual(plan.copy[0], { from: 0, to: 0, size: 100 });
  assert.equal(plan.fetch.length, 1);
  assert.deepEqual(plan.fetch[0], { from: 100, to: 300 });
  assert.equal(plan.reuse, 100);
  assert.equal(plan.total, 300);
});

test("plan: 摘要相同但大小不同按下载处理", () => {
  const plan = planDifferential(mkMap([100], ["a"]), mkMap([50], ["a"]));
  assert.equal(plan.copy.length, 0);
  assert.equal(plan.fetch.length, 1);
  assert.deepEqual(plan.fetch[0], { from: 0, to: 100 });
  assert.equal(plan.reuse, 0);
});

test("plan: 相邻缺失块合并成一个 range", () => {
  const plan = planDifferential(
    mkMap([100, 200, 300, 100, 100], ["a", "b", "c", "d", "e"]),
    mkMap([100, 200, 300, 100, 100], ["a", "b", "x", "d", "e"]),
  );
  assert.equal(plan.fetch.length, 1);
  assert.deepEqual(plan.fetch[0], { from: 300, to: 600 });
  assert.equal(plan.copy.length, 4);
  assert.equal(plan.reuse, 500);
});

test("plan: 首尾缺失也不合并错", () => {
  const plan = planDifferential(
    mkMap([100, 100, 100], ["a", "b", "c"]),
    mkMap([100, 100, 100], ["x", "b", "y"]),
  );
  assert.equal(plan.fetch.length, 2);
  assert.deepEqual(plan.fetch[0], { from: 0, to: 100 });
  assert.deepEqual(plan.fetch[1], { from: 200, to: 300 });
  assert.equal(plan.copy.length, 1);
  assert.deepEqual(plan.copy[0], { from: 100, to: 100, size: 100 });
});

test("plan: 旧包重复摘要取第一块位置", () => {
  /* newMap 一块、oldMap 两块同摘要：只命中旧包第一块（offset 0），不取第二块（offset 100）。 */
  const plan = planDifferential(
    mkMap([100], ["dup"]),
    mkMap([100, 100], ["dup", "dup"]),
  );
  assert.equal(plan.copy.length, 1);
  assert.deepEqual(plan.copy[0], { from: 0, to: 0, size: 100 });
  assert.equal(plan.fetch.length, 0);
});

test("plan: 空 blockmap 出空计划", () => {
  const plan = planDifferential(mkMap([]), mkMap([]));
  assert.equal(plan.copy.length, 0);
  assert.equal(plan.fetch.length, 0);
  assert.equal(plan.reuse, 0);
  assert.equal(plan.total, 0);
});

/*
 * 金标准：拿真实的 0.1.0 发布产物（exe + blockmap + latest.yml）验证：
 * 块边界与文件字节严丝合缝、同一 map 全复用、篡改一块只补一块、sha512 对上清单。
 * release 目录被清理（.gitignore 产物）时整套跳过。
 */
const releaseDir = join(process.cwd(), "release");
const exePath = join(releaseDir, "Aurora-0.1.0-Setup.exe");
const blockmapPath = exePath + ".blockmap";
/* 清单固定在夹具里：release/latest.yml 会被下一次打包覆盖成新版本，
 * 而金标准 exe/blockmap 固定在 0.1.0，不能让两者版本漂移。 */
const latestYmlPath = join(process.cwd(), "tests", "fixtures", "Aurora-0.1.0-latest.yml");
const hasFixture = existsSync(exePath) && existsSync(blockmapPath) && existsSync(latestYmlPath);
const gzReal: Uint8Array | null = hasFixture ? readFileSync(blockmapPath) : null;
const exeSize = hasFixture ? statSync(exePath).size : 0;
const skipReason = "release 产物缺失，跳过金标准";

function sha512File(p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha512");
    const stream = createReadStream(p);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("base64")));
    stream.on("error", reject);
  });
}

test("金标准: 真实 blockmap 块边界与 exe 严丝合缝", { skip: hasFixture ? false : skipReason }, () => {
  const map = parseBlockMapGz(gzReal!);
  assert.equal(map.totalSize, exeSize);
  assert.ok(map.blocks.length > 1000, "块数 " + map.blocks.length);
  let off = 0;
  for (const b of map.blocks) {
    assert.equal(b.offset, off);
    assert.ok(b.size > 0 && b.size <= 32768, "块 " + off + " 大小 " + b.size);
    off += b.size;
  }
  assert.equal(off, exeSize);
});

test("金标准: 同一 blockmap 规划全部本地复用", { skip: hasFixture ? false : skipReason }, () => {
  const map = parseBlockMapGz(gzReal!);
  const plan = planDifferential(map, map);
  assert.equal(plan.fetch.length, 0);
  assert.equal(plan.copy.length, map.blocks.length);
  assert.equal(plan.reuse, map.totalSize);
  assert.equal(plan.total, exeSize);
});

test("金标准: 篡改一块摘要只补那一块", { skip: hasFixture ? false : skipReason }, () => {
  const map = parseBlockMapGz(gzReal!);
  const tampered = {
    blocks: map.blocks.map((b, i) => (i === 10 ? { ...b, checksum: "tampered" + i } : b)),
    totalSize: map.totalSize,
  };
  const plan = planDifferential(tampered, map);
  assert.equal(plan.fetch.length, 1);
  assert.equal(plan.fetch[0].from, map.blocks[10].offset);
  assert.equal(plan.fetch[0].to, map.blocks[10].offset + map.blocks[10].size);
  assert.equal(plan.copy.length, map.blocks.length - 1);
  assert.equal(plan.reuse + (plan.fetch[0].to - plan.fetch[0].from), plan.total);
});

test("金标准: release 的 exe sha512 与 latest.yml 一致", { skip: hasFixture ? false : skipReason }, async () => {
  const yml = readFileSync(latestYmlPath, "utf8");
  const m = /^sha512:\s*(\S+)/m.exec(yml);
  assert.ok(m, "latest.yml 里没有 sha512 字段");
  assert.equal(await sha512File(exePath), m![1]);
});

