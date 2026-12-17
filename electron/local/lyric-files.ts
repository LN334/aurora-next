import fs from "node:fs";
import path from "node:path";
import type { Lyrics } from "../providers/types";
import { krcToEnhancedLrc } from "../pure/enhanced-lrc";
import { yrcToEnhancedLrc } from "../pure/yrc";
import { qrcToEnhancedLrc } from "../pure/qrc";
import { ttmlToLrc, vttToLrc } from "../pure/subtitle";
import { decryptKrc } from "../kugou/lyrics";

/**
 * 本地歌词文件识别。
 *
 * 播放本机歌时，在音频文件同目录找同名歌词文件（.lrc/.yrc/.qrc/.krc/.vtt/.ttml），
 * 读进来统一转成增强 LRC——渲染层只认这一种形状，不关心文件长什么样。
 * 找不到就返回 null，交给调用方去做在线匹配。
 */

/** 找文件按这个顺序：最常见的 LRC 优先，逐字格式排在纯行级前面。 */
const LYRIC_EXTS = [".lrc", ".yrc", ".qrc", ".krc", ".vtt", ".ttml"] as const;

/** 明文 KRC 的第一行是「[起始毫秒,时长毫秒]」。 */
const KRC_PLAIN = /^\[\d+,\d+\]/;

/** 同目录、同文件名、按扩展名优先级找歌词文件；没有就 null。 */
export function findLocalLyricFile(audioPath: string): string | null {
  const dir = path.dirname(audioPath);
  const base = path.basename(audioPath, path.extname(audioPath));
  for (const ext of LYRIC_EXTS) {
    const candidate = path.join(dir, base + ext);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* 不存在就试下一个扩展名 */
    }
  }
  return null;
}

/** 一份歌词文件 → 增强 LRC；格式认不出或内容为空返回 null。 */
function convertFile(content: string, ext: string): string | null {
  const text = content.replace(/^\uFEFF/, "");
  /* U+FFFD 是解码失败留下的替换字符，合法歌词不该有；出现就按没有处理。 */
  if (text.includes("\uFFFD")) return null;
  if (!text.trim()) return null;
  let lrc: string;
  switch (ext) {
    case ".lrc":
      lrc = text;
      break;
    case ".yrc":
      lrc = yrcToEnhancedLrc(text);
      break;
    case ".qrc":
      lrc = qrcToEnhancedLrc(text);
      break;
    case ".krc":
      /* 明文直接转；酷狗下载的加密 KRC（base64+异或+zlib）先解密。 */
      if (KRC_PLAIN.test(text.trimStart().split(/\r?\n/)[0])) {
        lrc = krcToEnhancedLrc(text);
      } else {
        lrc = krcToEnhancedLrc(decryptKrc(text.trim()));
      }
      break;
    case ".vtt":
      lrc = vttToLrc(text);
      break;
    case ".ttml":
      lrc = ttmlToLrc(text);
      break;
    default:
      return null;
  }
  return lrc.trim() ? lrc : null;
}

/**
 * 读一首本机歌的歌词：找文件 → 转增强 LRC。
 * 读失败、格式认不出都按「没有」处理——歌词是可选内容，不该拖累播放。
 */
export function readLocalLyric(audioPath: string): Lyrics | null {
  const file = findLocalLyricFile(audioPath);
  if (!file) return null;
  try {
    const lrc = convertFile(fs.readFileSync(file, "utf8"), path.extname(file).toLowerCase());
    if (!lrc) return null;
    return { lrc, translation: null };
  } catch {
    return null;
  }
}
