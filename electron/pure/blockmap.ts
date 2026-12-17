import { gunzipSync } from "node:zlib";

/**
 * electron-builder blockmap 的解析与差分规划，纯函数、不碰 electron。
 *
 * blockmap 文件是 gzip 的 JSON：{ version: "2", files: [{ name, offset, checksums, sizes }] }。
 * v2 用 Rabin 内容定义分块（8K~32K），每块的摘要写进 checksums（blake2b-18 的 base64）。
 * 内容定义分块的好处：新包没变动的区域会产生与旧包完全相同的块，
 * 客户端拿 checksums 做字符串相等匹配就能知道哪块可以从旧包本地复用。
 */

export type Block = { checksum: string; offset: number; size: number };

export type ParsedBlockMap = {
  blocks: Block[];
  /** 所有块大小之和，即文件总大小。 */
  totalSize: number;
};

export function parseBlockMapGz(gz: Uint8Array): ParsedBlockMap {
  const raw = JSON.parse(gunzipSync(gz).toString("utf8")) as {
    version?: string;
    files?: { name?: string; offset?: number; checksums?: string[]; sizes?: number[] }[];
  };
  if (raw.version !== "2") throw new Error("blockmap 版本 " + String(raw.version) + " 不支持");
  const file = raw.files?.[0];
  if (
    !file ||
    !Array.isArray(file.checksums) ||
    !Array.isArray(file.sizes) ||
    file.checksums.length !== file.sizes.length
  ) {
    throw new Error("blockmap 结构不完整");
  }
  let offset = Number(file.offset ?? 0);
  const blocks: Block[] = [];
  for (let i = 0; i < file.checksums.length; i++) {
    const size = file.sizes[i];
    if (!Number.isInteger(size) || size <= 0) throw new Error("blockmap 第 " + i + " 块大小非法");
    const checksum = file.checksums[i];
    if (typeof checksum !== "string" || !checksum) throw new Error("blockmap 第 " + i + " 块摘要非法");
    blocks.push({ checksum, offset, size });
    offset += size;
  }
  return { blocks, totalSize: offset - Number(file.offset ?? 0) };
}

/** 从旧包拷一块（from/size 是旧包内偏移）。 */
export type CopyTask = { from: number; to: number; size: number };
/** 从远端拉一个连续区间（to 是不含的结束偏移）。 */
export type FetchTask = { from: number; to: number };

export type DiffPlan = {
  copy: CopyTask[];
  fetch: FetchTask[];
  /** 能本地复用的字节数。 */
  reuse: number;
  /** 新包总字节数。 */
  total: number;
};

/**
 * 用旧包 blockmap 给新包规划差分：摘要相同的块从旧包本地拷，
 * 其余块按连续区间合并成下载任务。
 *
 * 摘要相同但大小不同的块不信任（理论上不可能，防算法变更后的假命中），按下载处理。
 */
export function planDifferential(newMap: ParsedBlockMap, oldMap: ParsedBlockMap): DiffPlan {
  const oldIndex = new Map<string, { offset: number; size: number }>();
  for (const b of oldMap.blocks) {
    if (!oldIndex.has(b.checksum)) oldIndex.set(b.checksum, { offset: b.offset, size: b.size });
  }
  const copy: CopyTask[] = [];
  const fetch: FetchTask[] = [];
  let reuse = 0;
  for (const b of newMap.blocks) {
    const old = oldIndex.get(b.checksum);
    if (old && old.size === b.size) {
      copy.push({ from: old.offset, to: b.offset, size: b.size });
      reuse += b.size;
      continue;
    }
    /* 相邻的缺失块合并成一个 range，少发请求。 */
    const last = fetch[fetch.length - 1];
    if (last && last.to === b.offset) last.to = b.offset + b.size;
    else fetch.push({ from: b.offset, to: b.offset + b.size });
  }
  return { copy, fetch, reuse, total: newMap.totalSize };
}

