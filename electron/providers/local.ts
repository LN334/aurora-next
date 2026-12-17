import path from "node:path";
import { mediaUrlFor } from "../media/protocol";
import { readLibrary } from "../local/store";
import { readLocalLyric } from "../local/lyric-files";
import { callProvider } from "./registry";
import type { Lyrics, Provider, ProviderId, Track } from "./types";

/**
 * 本机曲目的身份就是绝对路径：库里路径唯一，省掉一层编解码。
 * 只有拼 aurora-media 的 URL 时才 base64url（pathname 放不下盘符与中文）。
 */
function toTrack(t: {
  path: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  cover?: string;
}): Track {
  return {
    id: "local:" + t.path,
    provider: "local",
    nativeId: t.path,
    title: t.title,
    artists: [t.artist],
    album: t.album,
    albumId: null,
    duration: t.duration,
    cover: t.cover ?? null,
    fee: 0,
    artistId: null,
  };
}

export const localProvider: Provider = {
  id: "local",
  label: "本机",
  accent: "#8b8b99",
  capabilities: ["search", "stream", "lyrics"],

  async search(query, limit = 30) {
    const q = query.trim().toLowerCase();
    const songs = !q
      ? []
      : readLibrary()
          .tracks.filter((t) => {
            return (
              t.title.toLowerCase().includes(q) ||
              t.artist.toLowerCase().includes(q) ||
              t.album.toLowerCase().includes(q)
            );
          })
          .slice(0, limit)
          .map(toTrack);
    return { songs, albums: [], artists: [] };
  },

  async stream(nativeId) {
    const file = path.normalize(nativeId);
    const known = readLibrary().tracks.some((t) => path.normalize(t.path) === file);
    if (!known) throw new Error("该文件已不在库中，请重新扫描本机目录");
    return { url: mediaUrlFor(file), bitrate: 0, level: "本地", trial: false, expiresAt: null };
  },

  /**
   * 本机歌的歌词，两级找：
   *  1. 同目录同名歌词文件（.lrc/.yrc/.qrc/.krc/.vtt/.ttml），读到即用；
   *  2. 没有文件就按「歌名 + 艺人」到各平台搜，命中（标题一致 + 艺人沾边 +
   *     时长相近）再拿它的歌词。registry 的 lyrics 通道会把结果落盘缓存，
   *     切歌回来不会反复找。
   */
  async lyrics(nativeId): Promise<Lyrics> {
    const file = path.normalize(nativeId);
    const local = readLocalLyric(file);
    if (local) return local;
    const track = readLibrary().tracks.find((t) => path.normalize(t.path) === file);
    if (track) {
      const online = await matchOnlineLyrics({
        title: track.title,
        artist: track.artist,
        duration: track.duration,
      });
      if (online) return online;
    }
    return { lrc: null, translation: null };
  },
};

/** 匹配时先把标题艺人抹平成同一把尺子：去空白、去标点、转小写。 */
const normalize = (value: string) =>
  value.toLowerCase().replace(/[\s\-_·,，、()（）\[\]【】'"]/g, "");

/**
 * 本地曲目信息 vs 平台候选的相似分。
 *
 * 标题相等 3 分，只互相包含 1 分（光包含不可信）；艺人沾边 2 分；时长差
 * 3 秒内 1 分。满 3 分才算「同一首」——标题相等即达线，只包含则必须艺人
 * 也沾边，避免「晴天」撞上「晴天(Live)」「晴天和雨天」。
 */
function scoreOf(
  local: { title: string; artist: string; duration: number },
  remote: Track,
): number {
  const lt = normalize(local.title);
  const rt = normalize(remote.title);
  if (!lt || !rt) return 0;
  let score = 0;
  if (lt === rt) score += 3;
  else if (lt.length >= 4 && rt.length >= 4 && (lt.includes(rt) || rt.includes(lt))) score += 1;
  const la = normalize(local.artist);
  const ra = normalize(remote.artists.join(""));
  if (la && ra && (la === ra || la.includes(ra) || ra.includes(la))) score += 2;
  if (local.duration > 0 && remote.duration > 0 && Math.abs(local.duration - remote.duration) <= 3) score += 1;
  return score;
}

/** 按此顺序试：网易云、QQ、酷狗、汽水。B 站的歌词对不上曲库，不参与。 */
const MATCH_PROVIDERS: ProviderId[] = ["netease", "qq", "kugou", "qishui"];

/**
 * 在线匹配：逐平台「搜歌 → 挑最高分 → 要歌词」，第一家拿到就收工。
 * 全部拿不到返回 null；搜歌词都是只读操作，失败静默换下一家。
 */
async function matchOnlineLyrics(info: {
  title: string;
  artist: string;
  duration: number;
}): Promise<Lyrics | null> {
  const query = (info.title + " " + info.artist).trim();
  for (const id of MATCH_PROVIDERS) {
    const search = await callProvider(id, "search", [query, 10, "song"]);
    if (!search.ok || !search.data) continue;
    const songs = (search.data as { songs?: Track[] }).songs ?? [];
    let best: Track | null = null;
    let bestScore = 0;
    for (const song of songs) {
      const score = scoreOf(info, song);
      if (score > bestScore) {
        bestScore = score;
        best = song;
      }
    }
    if (!best || bestScore < 3) continue;
    const lyric = await callProvider(id, "lyrics", [best.nativeId]);
    if (lyric.ok && lyric.data && (lyric.data as Lyrics).lrc) return lyric.data as Lyrics;
  }
  return null;
}

