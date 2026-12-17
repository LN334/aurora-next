import { stamp } from "./enhanced-lrc";

/**
 * 字幕格式 → 普通 LRC。
 *
 * 本地歌词文件里会出现 WebVTT 与 TTML（视频平台下载、字幕工具导出的常客）。
 * 它们只有「一句话的开始时间」，没有逐字信息，转成行级 LRC 即可——
 * 渲染层会按权重把字铺开，与平台行级歌词走同一条路。
 */

/** WebVTT 的时间戳行：「[HH:]MM:SS.mmm --> …」。 */
const VTT_CUE = /^(?:(\d{1,2}):)?(\d{2}):(\d{2})\.(\d{1,3})\s*-->/;

/** 秒 → LRC 行，用 stamp 保证与增强 LRC 同一套格式。 */
const lrcLine = (sec: number, text: string) => "[" + stamp(Math.round(sec * 1000)) + "]" + text;

/**
 * WebVTT → LRC。
 *
 * 只收 cue 正文：NOTE/Style/Region 段落与内联标签（<c.lime> 之类）都丢掉；
 * 一个 cue 的多行文本并成一行，按 VTT 惯例用空格隔开。
 */
export function vttToLrc(vtt: string): string {
  const out: string[] = [];
  let start: number | null = null;
  let pending: string[] = [];
  let inNote = false;

  const flush = () => {
    const text = pending.join(" ").replace(/\s+/g, " ").trim();
    if (text && start !== null) out.push(lrcLine(start, text));
    pending = [];
    start = null;
  };

  for (const raw of vtt.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("NOTE")) {
      inNote = true;
      continue;
    }
    if (inNote) {
      if (!line) inNote = false;
      continue;
    }
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith("WEBVTT") || line.startsWith("STYLE") || line.startsWith("REGION")) continue;
    const cue = VTT_CUE.exec(line);
    if (cue) {
      flush();
      start = Number(cue[1] ?? 0) * 3600 + Number(cue[2]) * 60 + Number(cue[3]) + Number("0." + cue[4]);
      continue;
    }
    /* 时间戳行之前的行是 cue 标识（id），收不得。 */
    if (start === null) continue;
    pending.push(line.replace(/<[^>]+>/g, ""));
  }
  flush();
  return out.join("\n");
}

/** TTML 的一个 <p>：属性 + 正文。 */
const TTML_P = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
/** begin 属性值。 */
const TTML_BEGIN = /\bbegin\s*=\s*["\']([^"\']+)["\']/i;

/** TTML 时间表达：时钟（HH:MM:SS.mmm，时可缺省）或秒数（1.234s）。 */
function ttmlTime(value: string): number | null {
  const clock = /^(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(value.trim());
  if (clock) {
    return Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]) + Number("0." + (clock[4] ?? "0"));
  }
  const secs = /^([\d.]+)s$/.exec(value.trim());
  if (secs) return Number(secs[1]);
  return null;
}

/** XML 转义与数字字符引用还原成字面文本。 */
function decodeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_all, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_all, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "\'")
    .replace(/&amp;/g, "&");
}

/**
 * TTML → LRC。
 *
 * 一行 <p begin="…"> 就是一句歌词：换行标签换成空格、其余内联标签剥掉、
 * XML 转义还原；begin 缺省或读不出的行直接跳过。
 */
export function ttmlToLrc(ttml: string): string {
  const out: string[] = [];
  TTML_P.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TTML_P.exec(ttml)) !== null) {
    const begin = TTML_BEGIN.exec(match[1]);
    if (!begin) continue;
    const sec = ttmlTime(begin[1]);
    if (sec === null) continue;
    const text = decodeXml(match[2].replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!text) continue;
    out.push(lrcLine(sec, text));
  }
  return out.join("\n");
}
