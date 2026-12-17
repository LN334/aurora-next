import { app, BrowserWindow, ipcMain, net, Notification, session, shell } from "electron";
import { createHash, type Hash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { spawn } from "node:child_process";
import { boot } from "./boot";
import { parseBlockMapGz, planDifferential, type FetchTask, type ParsedBlockMap } from "./pure/blockmap";

export type UpdateState =
  | { status: "idle" }
  | { status: "disabled"; reason: string }
  | { status: "checking" }
  | { status: "available"; version: string; notes: string | null; size: number }
  | { status: "latest"; version: string }
  | { status: "downloading"; percent: number; transferred: number; total: number; bps: number; source: string }
  | { status: "ready"; version: string }
  /* 远端版本号比本机还低：项目重构后版本号回落到 0.1.0，只给下载入口，不自动装。 */
  | { status: "manual"; version: string; url: string }
  | { status: "error"; message: string };

/*
 * 更新源自己实现，不用 electron-updater 的 feed。
 *
 * 原因：这台机器上 github.com 直连是不通的（releases/latest/download 会一直
 * 挂到超时），而 api.github.com 通。electron-updater 的 generic/github 两种
 * provider 都绕不开 github.com——generic 拼的是 <url>/latest.yml，github
 * provider 拿的是资产的 browser_download_url，都在主站。所以检查与下载都
 * 改走 REST API：assets 接口带 Accept: application/octet-stream 会 302 到
 * release-assets.githubusercontent.com，这条路是通的。
 *
 * 校验没有放松：latest.yml 里的 sha512 拿来比，对不上就删包报错。
 */
const REPO = process.env.AURORA_UPDATE_REPO ?? "LN334/aurora-next";
/** 项目重构后本仓库就是新版所在，下载入口与更新检查同源。 */
const NEXT_REPO = REPO;
const API_LATEST = "https://api.github.com/repos/" + REPO + "/releases/latest";
/** 指向一个放 latest.yml + 安装包的静态目录（自建镜像/内网测试用）。 */
const MIRROR = (process.env.AURORA_UPDATE_URL ?? "").replace(/\/+$/, "");
/**
 * 下载加速前缀，逗号分隔，例如 https://ghproxy.example/ 。
 * 拼在 github 原始下载地址前面，只影响安装包，不影响检查。
 */
const PROXIES = (process.env.AURORA_UPDATE_PROXIES ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
/** 调试时可能想设 0；`Number(x) || 默认` 会把 0 当成没设，这里显式判空。 */
const START_DELAY_MS = process.env.AURORA_UPDATE_DELAY_MS === undefined || process.env.AURORA_UPDATE_DELAY_MS === ""
  ? 8_000
  : Math.max(0, Number(process.env.AURORA_UPDATE_DELAY_MS) || 0);
const REQ_TIMEOUT = 25_000;
/** 下载中这么久收不到一个字节就换源。大包不能设整条请求的绝对时限。 */
const STALL_MS = 30_000;
/** 换源探测的单源预算，探不通的那个不该拖着整体。 */
const PROBE_TIMEOUT = 8_000;

let state: UpdateState = { status: "idle" };
let wired = false;
/** --update-probe 跑的时候，把每一步都记下来一起吐盘，省得去翻 app 日志。 */
const probeLog: string[] = [];

function note(line: string): void {
  if (probeLog.length < 200) probeLog.push(line);
}

/** 待安装包的本地路径与版本。 */
let pending: { file: string; version: string } | null = null;
/** 最近一次检查拿到的下载线索。 */
let foundRef: Found | null = null;
/** 正在下载中最新的进度采样（算瞬时速度用）。 */
let sampleAt = 0;
let sampleBytes = 0;

function broadcast(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send("update:state", state);
  }
}

/* 调试用：把当前状态吐给截图/探针脚本。 */
export function currentUpdateState(): UpdateState {
  return state;
}

function notify(title: string, body: string): void {
  /* 更新是后台做的，界面在设置里，系统通知是唯一能在别的页面看到的提示。 */
  try {
    if (!Notification.isSupported()) return;
    new Notification({ title, body, silent: true }).show();
  } catch (error) {
    boot("update notify failed: " + reasonOf(error));
  }
}
function set(next: UpdateState): void {
  state = next;
  broadcast();
}

function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, " ").slice(0, 160);
}

function cmp(a: string, b: string): number {
  const norm = (v: string) => v.replace(/^v/i, "").split(/[.+-]/).slice(0, 3).map((n) => Number(n) || 0);
  const [x, y] = [norm(a), norm(b)];
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

const UA = { "User-Agent": "Aurora-Updater", "X-GitHub-Api-Version": "2022-11-28" };

/*
 * 更新走一个独立的直连会话，不跟系统代理。
 *
 * 本机的现实是：系统代理指向 127.0.0.1:7890，而那个端口对 github 是黑洞
 * （连上不返回，一路挂到超时），直连 api.github.com 反而 200。net.fetch 默认
 * 用 defaultSession，会老老实实走系统代理，于是检查更新永远停在「检查中」。
 * 又不能把整个应用改成直连——平台上那些 API 与音频流还得靠代理。
 * 所以单独开一个 partition，只让它直连。
 */
let direct: Electron.Session | null = null;

function updateSession(): Electron.Session {
  if (!direct) {
    direct = session.fromPartition("aurora-updater");
    void direct.setProxy({ mode: "direct" });
  }
  return direct;
}

/** 直连发请求；万一直连不通（有些网络反过来只放代理），再退回系统代理试一次。 */
async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await updateSession().fetch(url, init);
  } catch (error) {
    boot("update: direct failed (" + reasonOf(error) + "), retry via system proxy");
    return await net.fetch(url, init);
  }
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await request(url, { headers: { ...UA, Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(REQ_TIMEOUT) });
  if (!res.ok) throw new Error("GitHub API " + res.status);
  return (await res.json()) as T;
}

async function fetchText(url: string, headers: Record<string, string> = UA): Promise<string> {
  const res = await request(url, { headers, signal: AbortSignal.timeout(REQ_TIMEOUT) });
  if (!res.ok) throw new Error("HTTP " + res.status + " " + url);
  return await res.text();
}

type Asset = { id: number; name: string; size: number };
type Release = { tag_name: string; name: string | null; body: string | null; assets: Asset[]; html_url: string };

/** latest.yml 里够用的那几行；不引 yaml 依赖，格式由 electron-builder 写死。 */
type Manifest = { version: string; url: string; sha512: string; size: number };

function parseManifest(raw: string): Manifest {
  const version = /^version:\s*(\S+)/m.exec(raw)?.[1] ?? "";
  const url = /^\s*-\s*url:\s*(\S+)/m.exec(raw)?.[1] ?? "";
  const sha512 = /sha512:\s*(\S+)/m.exec(raw)?.[1] ?? "";
  const size = Number(/^\s*size:\s*(\d+)/m.exec(raw)?.[1] ?? 0);
  if (!version || !url || !sha512) throw new Error("latest.yml 字段不全");
  return { version, url, sha512, size };
}

/**
 * 已校验安装包的持久缓存目录。放在 userData 而不是 temp：装完不删，下次更新拿它当差分底包。
 */
function stashDir(): string {
  const dir = join(app.getPath("userData"), "update-cache");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 缓存目录的索引：只记当前这份包是谁、多大、sha512 多少。 */
type StashMeta = { version: string; file: string; sha512: string; size: number };

function readStashMeta(): StashMeta | null {
  try {
    const meta = JSON.parse(readFileSync(join(stashDir(), "meta.json"), "utf8")) as StashMeta;
    if (!meta || typeof meta.file !== "string" || !meta.file) return null;
    return meta;
  } catch {
    return null;
  }
}

async function lookupMirror(): Promise<Found | null> {
  const manifest = parseManifest(await fetchText(MIRROR + "/latest.yml"));
  if (cmp(manifest.version, app.getVersion()) <= 0) return null;
  // 自建镜像可以放一份 notes.txt 当发行说明，没有就算了。
  const notes = await fetchText(MIRROR + "/notes.txt").then(
    (text) => text.trim().slice(0, 600) || null,
    () => null,
  );
  return {
    version: manifest.version,
    notes,
    manifest,
    tag: null,
    assetUrl: null,
    mirror: MIRROR + "/" + encodeURIComponent(manifest.url),
    blockmapAssetUrl: null,
    blockmapMirrorUrl: MIRROR + "/" + encodeURIComponent(manifest.url) + ".blockmap",
  };
}

async function lookupGithub(): Promise<Found | Manual | null> {
  const rel = await fetchJson<Release>(API_LATEST);
  if (!rel || !rel.tag_name) throw new Error("release 数据为空");
  const order = cmp(rel.tag_name, app.getVersion());
  /*
   * 远端比本机还低：项目重构后版本号重置成 0.1.0。这时候不能报「已是最新」——
   * 要让用户知道该去下新包，而不是干等自动更新（semver 不会往回走）。
   */
  if (order < 0) {
    return { kind: "manual", version: rel.tag_name.replace(/^v/i, ""), url: rel.html_url };
  }
  if (order === 0) return null;

  const ymlAsset = rel.assets.find((a) => a.name === "latest.yml");
  if (!ymlAsset) throw new Error("该 release 缺 latest.yml");
  /*
   * assets 端点回什么由 Accept 决定：默认给的是资产 JSON 元数据（名字、大小…），
   * 不是文件本身。不带 application/octet-stream 就会把 JSON 当 yml 解析，报「字段不全」。
   */
  const manifest = parseManifest(
    await fetchText("https://api.github.com/repos/" + REPO + "/releases/assets/" + ymlAsset.id, {
      ...UA,
      Accept: "application/octet-stream",
    }),
  );

  // 清单里声明的安装包名，去 assets 里找对应的 id；找到才能用 API 通道下载。
  const exe = rel.assets.find((a) => a.name === manifest.url) ?? rel.assets.find((a) => /\.exe$/i.test(a.name));
  if (!exe) throw new Error("该 release 缺 exe");
  /* 同名 .blockmap 资产是差分的底图；发版流程一直上传它，缺了就不做差分。 */
  const blockmapAsset = rel.assets.find((a) => a.name === manifest.url + ".blockmap");
  return {
    version: manifest.version,
    notes: (rel.body ?? "").slice(0, 600) || null,
    manifest,
    tag: rel.tag_name,
    assetUrl: "https://api.github.com/repos/" + REPO + "/releases/assets/" + exe.id,
    mirror: null,
    blockmapAssetUrl: blockmapAsset
      ? "https://api.github.com/repos/" + REPO + "/releases/assets/" + blockmapAsset.id
      : null,
    blockmapMirrorUrl: null,
  };
}

/**
 * 检查更新。返回可用版本与下载所需的一切。
 *
 * 配了镜像就先走镜像，镜像挂了不再干等——回落到 GitHub 自己，两条路只要通一条
 * 就能查到新版本；两条都断才把错误抛给界面。
 */
type Found = {
  version: string;
  notes: string | null;
  manifest: Manifest;
  tag: string | null;
  assetUrl: string | null;
  mirror: string | null;
  /** blockmap 资产（github 通道），差分下载用；没有就不做差分。 */
  blockmapAssetUrl: string | null;
  /** 镜像目录里的 blockmap 地址，可用性与安装包镜像一致。 */
  blockmapMirrorUrl: string | null;
};

/** 版本号倒挂时的结果：只带下载页地址。 */
type Manual = { kind: "manual"; version: string; url: string };

async function lookup(): Promise<Found | Manual | null> {
  if (MIRROR) {
    try {
      return await lookupMirror();
    } catch (error) {
      boot("update: mirror failed (" + reasonOf(error) + "), fall back to github");
    }
  }
  return await lookupGithub();
}

/** 一个下载源。name 进日志，headers 是因为 API 资产通道要指定 Accept 才会 302。 */
type Source = { name: string; url: string; headers: Record<string, string> };

function sourcesOf(found: Found): Source[] {
  const out: Source[] = [];
  if (found.mirror) out.push({ name: "镜像", url: found.mirror, headers: {} });
  if (found.assetUrl) {
    out.push({
      name: "GitHub API",
      url: found.assetUrl,
      headers: { ...UA, Accept: "application/octet-stream" },
    });
  }
  if (found.tag) {
    const direct =
      "https://github.com/" + REPO + "/releases/download/" + encodeURIComponent(found.tag) + "/" + encodeURIComponent(found.manifest.url);
    out.push({ name: "GitHub 直连", url: direct, headers: {} });
    for (const prefix of PROXIES) {
      out.push({ name: "加速 " + prefix.replace(/^https?:\/\//, "").replace(/\/+$/, ""), url: prefix + direct, headers: {} });
    }
  }
  return out;
}

/**
 * 探一下这个源能不能拿字节。
 *
 * 只要一个字节：Range: bytes=0-0。能返回 206 或 200 都算通——有些 CDN 忽略
 * Range 直接吐整包，这里读完头就取消，不真收 body。
 */
async function probe(source: Source): Promise<number | null> {
  const began = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT);
  try {
    const res = await request(source.url, {
      headers: { ...source.headers, Range: "bytes=0-0" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    await res.body?.cancel().catch(() => undefined);
    return Date.now() - began;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 并发探所有源，可用的按快慢排；一个都不通就把原顺序原样交出去，让下载自己再试。 */
async function rank(sources: Source[]): Promise<Source[]> {
  const timed = await Promise.all(
    sources.map(async (source) => ({ source, ms: await probe(source) })),
  );
  const ok = timed.filter((t) => t.ms !== null).sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));
  if (ok.length === 0) {
    boot("update: no source answered the probe, try in order");
    return sources;
  }
  const summary = ok.map((t) => t.source.name + "=" + t.ms + "ms").join(", ");
  boot("update: sources " + summary);
  note("probe " + summary);
  return ok.map((t) => t.source);
}

/** 已有半截包的摘要；续传时得把它接着喂进 sha512，否则整包校验永远对不上。 */
async function hashOfFile(file: string, hash: Hash): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const input = createReadStream(file);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("end", () => resolve());
    input.on("error", reject);
  });
}

/**
 * 从一个源把包拉全，写进 part。能续就续。
 *
 * 返回 true 表示包已经完整落到 part（还没校验）；抛错表示这个源没成，
 * part 会留着给下一个源接着下。
 */
async function pull(source: Source, part: string, total: number, onProgress: (got: number) => void): Promise<void> {
  const have = existsSync(part) ? statSync(part).size : 0;
  if (have > 0) {
    if (have >= total && total > 0) return;
    boot("update: resume " + have + "/" + total + " from " + source.name);
    note("resume " + have + "/" + total + " via " + source.name);
  }

  const controller = new AbortController();
  let stall = setTimeout(() => controller.abort(), STALL_MS);
  const headers: Record<string, string> = { ...source.headers };
  if (have > 0) headers.Range = "bytes=" + have + "-";

  let res: Response;
  try {
    res = await request(source.url, { headers, signal: controller.signal });
  } catch (error) {
    clearTimeout(stall);
    throw error;
  }

  let start = have;
  if (res.status === 416) {
    /* 服务器说这个范围越界：本地那段已经不比它小了，当成下完了交给校验。 */
    clearTimeout(stall);
    return;
  }
  if (!res.ok || !res.body) {
    clearTimeout(stall);
    throw new Error("HTTP " + res.status);
  }
  if (res.status !== 206) {
    /* 不理 Range 的源：只能从头来，本地那截作废。 */
    start = 0;
    rmSync(part, { force: true });
  }
  const length = Number(res.headers.get("content-length") ?? 0);
  onProgress(start);

  const out = start > 0 ? createWriteStream(part, { flags: "r+", start }) : createWriteStream(part);
  let got = start;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      clearTimeout(stall);
      stall = setTimeout(() => controller.abort(), STALL_MS);
      got += value.byteLength;
      if (!out.write(value)) await new Promise<void>((r) => out.once("drain", () => r()));
      onProgress(got);
    }
  } finally {
    clearTimeout(stall);
    await new Promise<void>((r) => out.end(() => r()));
  }

  const written = existsSync(part) ? statSync(part).size : 0;
  if (total > 0 && written < total) {
    throw new Error("只下到 " + written + " / " + total + " 字节");
  }
  if (total === 0 && length > 0 && got < length) {
    throw new Error("只下到 " + got + " / " + length + " 字节");
  }
}

async function check(): Promise<UpdateState> {
  if (state.status === "disabled") return state;
  // 已下完的包不能被一次后台复查冲掉，否则用户点不到「重启并安装」。
  if (state.status === "checking" || state.status === "downloading" || state.status === "ready") return state;
  set({ status: "checking" });
  try {
    const found = await lookup();
    if (!found) {
      set({ status: "latest", version: app.getVersion() });
      boot("update: latest " + app.getVersion());
    } else if ("kind" in found) {
      boot("update: manual " + found.version + " " + found.url);
      set({ status: "manual", version: found.version, url: found.url });
    } else {
      boot("update: available " + found.version);
      pending = null;
      foundRef = found;
      set({ status: "available", version: found.version, notes: found.notes, size: found.manifest.size });
      notify("发现新版本 " + found.version, "正在后台下载，下载完退出应用就会装上新版。");
      /* 不再让用户点一次「下载」：发现就自己下，下完等退出应用时装。--update-no-download 只给检查测试用。 */
      if (!process.argv.includes("--update-no-download")) void download();
    }
  } catch (error) {
    boot("update check failed: " + reasonOf(error));
    set({ status: "error", message: "检查更新失败：" + reasonOf(error) });
  }
  return state;
}

let busy = false;

async function download(): Promise<UpdateState> {
  if (busy) {
    boot("update: download already running, ignore");
    return state;
  }
  busy = true;
  try {
    return await pullUpdate();
  } finally {
    busy = false;
  }
}

/** 真正的下载流程。连点两次会并发出两个写流踩同一个 .part，所以只从 download() 进。 */
/**
 * 块级差分下载。新包按 blockmap 分块，摘要与旧包相同的块直接从本地旧包拷，
 * 其余块按 Range 从源拉。拼出来的整包 sha512 对上 manifest 才作数；
 * 任何一步失败删掉半成品返回 false，让调用方回退整包下载。
 */
async function tryDifferential(found: Found, dest: string, sources: Source[]): Promise<boolean> {
  /* 这个版本上次已经下载并校验过（装到一半用户取消之类）：直接复用，一分流量不花。 */
  if (existsSync(dest) && statSync(dest).size === found.manifest.size) {
    const hash = createHash("sha512");
    await hashOfFile(dest, hash);
    if (hash.digest("base64") === found.manifest.sha512.trim()) {
      boot("update: reuse verified installer");
      note("reuse verified installer");
      return true;
    }
    rmSync(dest, { force: true });
  }

  const blockmapUrl = found.blockmapMirrorUrl ?? found.blockmapAssetUrl;
  if (!blockmapUrl) {
    boot("update: no blockmap asset, skip diff");
    return false;
  }
  const meta = readStashMeta();
  if (!meta) {
    boot("update: no stash, skip diff");
    return false;
  }
  const dir = stashDir();
  const oldFile = join(dir, meta.file);
  const oldMapFile = oldFile + ".blockmap";
  if (!existsSync(oldFile) || !existsSync(oldMapFile)) return false;

  /* 旧包先整包 sha512 验一遍，别在坏底子上拼。 */
  try {
    const oldHash = createHash("sha512");
    await hashOfFile(oldFile, oldHash);
    if (oldHash.digest("base64") !== meta.sha512) {
      boot("update: stash checksum mismatch, skip diff");
      return false;
    }
  } catch (error) {
    boot("update: stash verify failed (" + reasonOf(error) + "), skip diff");
    return false;
  }

  /* 拉新 blockmap：比安装包小三个数量级，走哪个源都行。 */
  let newGz: Buffer;
  try {
    const res = await request(blockmapUrl, {
      headers: found.blockmapAssetUrl ? { ...UA, Accept: "application/octet-stream" } : {},
      signal: AbortSignal.timeout(REQ_TIMEOUT),
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    newGz = Buffer.from(await res.arrayBuffer());
  } catch (error) {
    boot("update: blockmap fetch failed (" + reasonOf(error) + "), skip diff");
    return false;
  }

  let newMap: ParsedBlockMap;
  let oldMap: ParsedBlockMap;
  try {
    newMap = parseBlockMapGz(newGz);
    oldMap = parseBlockMapGz(readFileSync(oldMapFile));
  } catch (error) {
    boot("update: blockmap parse failed (" + reasonOf(error) + "), skip diff");
    return false;
  }
  if (newMap.totalSize !== found.manifest.size) {
    boot("update: blockmap size " + newMap.totalSize + " != manifest " + found.manifest.size + ", skip diff");
    return false;
  }

  const plan = planDifferential(newMap, oldMap);
  const reusePct = plan.total > 0 ? Math.round((plan.reuse / plan.total) * 100) : 0;
  boot("update: diff reuse " + reusePct + "% (" + plan.copy.length + " copy / " + plan.fetch.length + " fetch)");
  note("diff reuse " + reusePct + "% copy=" + plan.copy.length + " fetch=" + plan.fetch.length);

  const diffPart = dest + ".diffpart";
  rmSync(diffPart, { force: true });
  let fd: number;
  try {
    fd = openSync(diffPart, "w");
  } catch (error) {
    boot("update: diff open failed (" + reasonOf(error) + "), fall back to full");
    return false;
  }

  let transferred = 0;
  const progress = (got: number) => {
    const now = Date.now();
    if (now - sampleAt < 400) return;
    const bps = Math.round(((got - sampleBytes) * 1000) / (now - sampleAt));
    sampleAt = now;
    sampleBytes = got;
    set({
      status: "downloading",
      percent: plan.total ? Math.min(100, (got / plan.total) * 100) : 0,
      transferred: got,
      total: plan.total,
      bps,
      source: "差分",
    });
  };

  const fail = (why: string): boolean => {
    try {
      closeSync(fd);
    } catch {
      /* 已经关了 */
    }
    rmSync(diffPart, { force: true });
    boot("update: diff failed (" + why + "), fall back to full");
    return false;
  };

  /* 复用块：从旧包按位置读出来写进新包。单块最大 32K，一次读完。 */
  try {
    const oldFd = openSync(oldFile, "r");
    try {
      const blockBuf = Buffer.allocUnsafe(64 * 1024);
      for (const task of plan.copy) {
        let left = task.size;
        let readPos = task.from;
        let writePos = task.to;
        while (left > 0) {
          const n = readSync(oldFd, blockBuf, 0, Math.min(left, blockBuf.length), readPos);
          if (n <= 0) throw new Error("读旧包失败");
          writeSync(fd, blockBuf, 0, n, writePos);
          readPos += n;
          writePos += n;
          left -= n;
        }
        transferred += task.size;
        progress(transferred);
      }
    } finally {
      closeSync(oldFd);
    }
  } catch (error) {
    return fail(reasonOf(error));
  }

  /* 缺失区间：逐个 range 拉，源挂了换下一个，全灭才算失败。 */
  for (const range of plan.fetch) {
    let lastErr = "没有可用的下载源";
    let done = false;
    for (const source of sources) {
      try {
        await pullRange(source, range, fd, (got) => {
          transferred += got;
          progress(transferred);
        });
        done = true;
        break;
      } catch (error) {
        lastErr = reasonOf(error);
        boot("update: diff range via " + source.name + " failed (" + lastErr + ")");
      }
    }
    if (!done) return fail(lastErr);
  }

  try {
    closeSync(fd);
  } catch {
    /* 已经关了 */
  }

  /* 拼完整包 sha512 对上才算数。 */
  const hash = createHash("sha512");
  await hashOfFile(diffPart, hash);
  if (hash.digest("base64") !== found.manifest.sha512.trim()) {
    rmSync(diffPart, { force: true });
    boot("update: diff checksum mismatch, fall back to full");
    return false;
  }

  renameSync(diffPart, dest);
  /* blockmap 就在手上，直接落缓存，别再拉一次。 */
  await writeStash(found, dest, newGz);
  return true;
}

/**
 * 拉 [from, to) 区间写进 fd 的对应位置。要求源给 206，且实际收到的
 * 字节数正好覆盖区间；任何不符都抛错让上层换源。
 */
async function pullRange(source: Source, range: FetchTask, fd: number, onGot: (n: number) => void): Promise<void> {
  const length = range.to - range.from;
  const controller = new AbortController();
  let stall = setTimeout(() => controller.abort(), STALL_MS);
  let res: Response;
  try {
    res = await request(source.url, {
      headers: { ...source.headers, Range: "bytes=" + range.from + "-" + (range.to - 1) },
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(stall);
    throw error;
  }
  clearTimeout(stall);
  if (res.status !== 206 || !res.body) throw new Error("HTTP " + res.status);
  const contentRange = res.headers.get("content-range") ?? "";
  const total = Number(/^\s*bytes\s+\d+-\d+\/(\d+)/.exec(contentRange)?.[1] ?? 0);
  if (total > 0 && range.to > total) throw new Error("范围越界 " + contentRange);

  let got = 0;
  let pos = range.from;
  try {
    const reader = res.body.getReader();
    for (;;) {
      clearTimeout(stall);
      stall = setTimeout(() => controller.abort(), STALL_MS);
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      writeSync(fd, value, 0, value.byteLength, pos);
      pos += value.byteLength;
      got += value.byteLength;
      if (got > length) throw new Error("源返回超过请求区间");
      onGot(value.byteLength);
    }
  } finally {
    clearTimeout(stall);
  }
  if (got !== length) throw new Error("只收到 " + got + " / " + length + " 字节");
}

/**
 * 把已校验通过的包与它的 blockmap 落进持久缓存，供下次差分当底包。
 * blockmapGz 传内存里已下载好的；整包路径传 null，这里再拉一次（失败不致命）。
 */
async function writeStash(found: Found, dest: string, blockmapGz: Buffer | null): Promise<void> {
  try {
    const dir = stashDir();
    const file = basename(dest);
    const blockmapPath = join(dir, file + ".blockmap");
    if (!blockmapGz && !existsSync(blockmapPath)) {
      const blockmapUrl = found.blockmapMirrorUrl ?? found.blockmapAssetUrl;
      if (blockmapUrl) {
        try {
          const res = await request(blockmapUrl, {
            headers: found.blockmapAssetUrl ? { ...UA, Accept: "application/octet-stream" } : {},
            signal: AbortSignal.timeout(REQ_TIMEOUT),
          });
          if (res.ok) blockmapGz = Buffer.from(await res.arrayBuffer());
        } catch (error) {
          boot("update: stash blockmap skip (" + reasonOf(error) + ")");
        }
      }
    }
    if (blockmapGz) writeFileSync(blockmapPath, blockmapGz);
    writeFileSync(
      join(dir, "meta.json"),
      JSON.stringify(
        { version: found.version, file, sha512: found.manifest.sha512.trim(), size: found.manifest.size },
        null,
        2,
      ),
      "utf8",
    );
    /* 清掉别的版本残留，只留当前这份；占用中的（正在被安装器读）下回再清。 */
    for (const entry of readdirSync(dir)) {
      if (entry === file || entry === file + ".blockmap" || entry === "meta.json") continue;
      try {
        rmSync(join(dir, entry), { force: true });
      } catch {
        /* 占用中 */
      }
    }
    boot("update: stash saved " + found.version);
  } catch (error) {
    boot("update: stash failed (" + reasonOf(error) + ")");
  }
}

async function pullUpdate(): Promise<UpdateState> {
  if (state.status !== "available" || !foundRef) return state;
  const found = foundRef;
  const dest = join(stashDir(), found.manifest.url);
  const part = dest + ".part";
  const total = found.manifest.size;

  const sources = await rank(sourcesOf(found));
  if (sources.length === 0) {
    set({ status: "error", message: "没有可用的下载源" });
    return state;
  }

  sampleAt = Date.now();
  sampleBytes = existsSync(part) ? statSync(part).size : 0;

  /* 先试块级差分：本地有上次装好的包 + blockmap 就省一大半流量；失败回退整包。 */
  if (await tryDifferential(found, dest, sources)) {
    pending = { file: dest, version: found.version };
    boot("update: downloaded " + found.version + " " + statSync(dest).size + "B via diff");
    note("done " + statSync(dest).size + "B via diff");
    set({ status: "ready", version: found.version });
    notify("Aurora " + found.version + " 已就绪", "重启应用即可完成更新。");
    return state;
  }

  let lastError = "没有可用的下载源";
  let current = sources[0];

  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    current = source;
    try {
      await pull(source, part, total, (got) => {
        const now = Date.now();
        if (now - sampleAt < 400) return;
        const bps = Math.round(((got - sampleBytes) * 1000) / (now - sampleAt));
        sampleAt = now;
        sampleBytes = got;
        set({
          status: "downloading",
          percent: total ? Math.min(100, (got / total) * 100) : 0,
          transferred: got,
          total,
          bps,
          source: source.name,
        });
      });
    } catch (error) {
      lastError = source.name + "：" + reasonOf(error);
      boot("update: " + source.name + " failed (" + reasonOf(error) + ")");
      if (i < sources.length - 1) boot("update: switch to " + sources[i + 1].name);
      continue;
    }

    /* 拉完了：整包喂一遍 sha512，对得上才改名。 */
    const hash = createHash("sha512");
    await hashOfFile(part, hash);
    const digest = hash.digest("base64");
    if (digest !== found.manifest.sha512.trim()) {
      rmSync(part, { force: true });
      lastError = "校验失败（sha512 不匹配）";
      boot("update: checksum mismatch from " + source.name);
      continue;
    }

    renameSync(part, dest);
    pending = { file: dest, version: found.version };
    /* 包已校验过，顺手落进持久缓存当下次差分的底包（blockmap 拉不到也不碍事）。 */
    void writeStash(found, dest, null);
    boot("update: downloaded " + found.version + " " + statSync(dest).size + "B via " + source.name);
    note("done " + statSync(dest).size + "B via " + source.name);
    set({ status: "ready", version: found.version });
    notify("Aurora " + found.version + " 已就绪", "重启应用即可完成更新。");
    return state;
  }

  set({ status: "error", message: "下载更新失败：" + lastError + "（已试 " + current.name + "）" });
  boot("update download failed: " + lastError);
  return state;
}

/** 正在起安装器；退出钩子和「立即重启」共用这一个闸，避免装两遍。 */
let installing = false;

/**
 * 起安装器。成功解析 true，失败给界面一条错误。
 *
 * electron-builder 的 NSIS 安装器收到 --updated 就静默覆盖并保留快捷方式。
 * spawn 的失败是异步的（ENOENT/EACCES 走 error 事件），必须等一次 spawn 事件
 * 才知道真起来了没有，否则界面上会出现「点了没反应」。
 * Windows 上「文件不是可执行」这类错是同步抛的（spawn UNKNOWN），
 * 异步的 ENOENT/EACCES 才走 error 事件，两条都要接住。
 */
function launchInstaller(): Promise<boolean> {
  const file = pending?.file;
  if (!file || !existsSync(file)) return Promise.resolve(false);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(file, ["--updated"], { detached: true, stdio: "ignore" });
  } catch (error) {
    boot("update install failed: " + reasonOf(error));
    set({ status: "error", message: "无法运行安装包：" + reasonOf(error) });
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    child.once("spawn", () => {
      /* 父进程马上要退出，别让子进程句柄拖着事件循环。 */
      child.unref();
      resolve(true);
    });
    child.once("error", (error) => {
      const text = reasonOf(error);
      boot("update install failed: " + text);
      set({ status: "error", message: "无法运行安装包：" + text });
      resolve(false);
    });
  });
}

async function install(): Promise<boolean> {
  if (installing || state.status !== "ready") return false;
  installing = true;
  const ok = await launchInstaller();
  if (!ok) {
    installing = false;
    return false;
  }
  setTimeout(() => app.quit(), 400);
  return true;
}

/** 新版都发在新仓库，界面上「下载新版」固定开这里。 */
const NEXT_RELEASES = "https://github.com/" + NEXT_REPO + "/releases";
const RELEASES_URL = "https://github.com/" + REPO + "/releases";

/**
 * 打开下载页。只放行这两处 releases 地址——入口是从渲染进程叫过来的，
 * 参数必须当成不可信输入。
 */
function openDownload(url: unknown): void {
  const target = typeof url === "string" && url ? url : NEXT_RELEASES;
  const ok =
    target === NEXT_RELEASES ||
    target.startsWith(NEXT_RELEASES + "/") ||
    target === RELEASES_URL ||
    target.startsWith(RELEASES_URL + "/");
  if (!ok) {
    boot("update open rejected: " + String(target).slice(0, 80));
    return;
  }
  void shell.openExternal(target);
}

/** 启动后延迟检查一次：不跟开屏与首屏目录抢带宽。 */
export function initUpdater(): void {
  if (wired) return;
  wired = true;

  ipcMain.handle("update:get", () => state);
  ipcMain.handle("update:check", () => check());
  ipcMain.handle("update:download", () => download());
  ipcMain.handle("update:install", () => install());
  ipcMain.handle("update:open-download", (_event, url: unknown) => openDownload(url));
  ipcMain.handle("app:version", () => app.getVersion());

  /*
   * --update-probe=<path>：一次性跑检查 + 下载，把状态与步骤吐盘再退出。
   * 只给测试脚本用，界面上没有入口。放在开发版判断之前，否则开发版永远走到 disabled。
   */
  const probeOut = process.argv.find((a) => a.startsWith("--update-probe="))?.slice("--update-probe=".length);
  if (probeOut) {
    void (async () => {
      try {
        await check();
        note("check -> " + state.status);
        if (state.status === "available") {
          note("sources " + sourcesOf(foundRef!).map((s) => s.name + " -> " + s.url).join(" | "));
        }
        if (!process.argv.includes("--update-no-download")) {
          /* 自动下载可能已经由 check 启动，这里等它跑完再收尾。 */
          for (let i = 0; i < 900 && (state.status === "available" || state.status === "downloading"); i++) {
            await new Promise((r) => setTimeout(r, 100));
          }
          note("download -> " + state.status);
        }
      } catch (error) {
        note("probe error " + reasonOf(error));
      }
      try {
        writeFileSync(probeOut, JSON.stringify({ state, probeLog }, null, 2), "utf8");
      } catch {
        /* 写不出去也退，测试脚本那边会看到文件缺失 */
      }
      setTimeout(() => app.exit(0), 200);
    })();
    return;
  }

  if (!app.isPackaged && process.env.AURORA_UPDATE_FORCE !== "1") {
    set({ status: "disabled", reason: "开发版不检查更新" });
    return;
  }

  /*
   * 上一轮留下的半截包不清了：那是下次续传的起点。
   * 只有版本对不上（新包换了名字）才在下载前被自己覆盖。
   */

  setTimeout(() => {
    void check();
  }, START_DELAY_MS);
  // 长期开着也得能发现新版本：六小时复查一次，正在下载或已就绪时 check 会直接返回。
  setInterval(
    () => {
      void check();
    },
    6 * 60 * 60 * 1000,
  ).unref();

  /*
   * 包已经下好了：用户正常退出应用时顺手装上，下次打开就是新版。
   * 这样界面上一个按钮都不用点；「立即重启」只是提前触发同一条路径。
   */
  app.on("before-quit", () => {
    if (installing || state.status !== "ready") return;
    installing = true;
    boot("update: install before quit " + (pending?.version ?? ""));
    void launchInstaller().then((ok) => {
      if (!ok) installing = false;
    });
  });
}
