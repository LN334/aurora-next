import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeAlbums, mergeArtists, mergePlaylists, mergeTracks } from "../src/features/library/merge.ts";
import type { Album, Artist, Playlist, SourceId, Track } from "../src/features/library/model.ts";

/**
 * 多平台合一是这个播放器的立身之本：同一首歌在几家平台必须并成一行，
 * 而现场版、不同歌手的同名曲不能被误并。这里把判重规则和合并后的字段归属钉住。
 */

const track = (over: Partial<Track> & { id: string; source: SourceId }): Track => ({
  title: "晴天",
  artist: "周杰伦",
  album: "叶惠美",
  duration: 269,
  ...over,
});

const artist = (over: Partial<Artist> & { id: string; source: SourceId }): Artist => ({
  name: "周杰伦",
  count: 100,
  ...over,
});

const album = (over: Partial<Album> & { id: string; source: SourceId }): Album => ({
  name: "叶惠美",
  artist: "周杰伦",
  ...over,
});

const playlist = (over: Partial<Playlist> & { id: string; source: SourceId }): Playlist => ({
  name: "华语私人雷达",
  creator: "我",
  count: 30,
  ...over,
});

test("两家同一首歌并成一行，来源按固定顺序", () => {
  const out = mergeTracks([
    track({ id: "netease:1", source: "netease", nativeId: "1", cover: "https://a/1.jpg" }),
    track({ id: "qq:2", source: "qq", nativeId: "2", cover: "https://b/2.jpg" }),
  ]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].sources, ["netease", "qq"]);
  assert.equal(out[0].alts?.length, 2);
  assert.deepEqual(
    out[0].alts?.map((a) => a.provider),
    ["netease", "qq"],
  );
});

test("歌名大小写、空格、全角括号与 feat 归一后视为同一首", () => {
  const out = mergeTracks([
    track({ id: "netease:1", source: "netease", title: "Love Story", artist: "Taylor Swift" }),
    track({ id: "qq:2", source: "qq", title: "love  story", artist: "TAYLOR SWIFT" }),
    track({ id: "kugou:3", source: "kugou", title: "晴天（Live）", artist: "周杰伦" }),
    track({ id: "qishui:4", source: "qishui", title: "晴天 (Live)", artist: "周杰伦 feat. 某人" }),
  ]);
  assert.equal(out.length, 2);
  const live = out.find((t) => t.title.includes("晴天"));
  assert.deepEqual(live?.sources, ["kugou", "qishui"]);
});

test("不同版本与不同歌手的同名曲不合并", () => {
  const out = mergeTracks([
    track({ id: "a:1", source: "netease", title: "晴天" }),
    track({ id: "b:2", source: "qq", title: "晴天 Live" }),
    track({ id: "c:3", source: "kugou", title: "Intro", artist: "A" }),
    track({ id: "d:4", source: "qishui", title: "Intro", artist: "B" }),
  ]);
  assert.equal(out.length, 4);
});

test("主记录换成信息更全的那份，来源仍按顺序", () => {
  const out = mergeTracks([
    track({ id: "netease:1", source: "netease", nativeId: "1", cover: null }),
    track({ id: "qq:2", source: "qq", nativeId: "2", cover: "https://b/2.jpg" }),
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].source, "qq");
  assert.equal(out[0].cover, "https://b/2.jpg");
  assert.deepEqual(out[0].sources, ["netease", "qq"]);
});

test("同一家平台的原始 id 不会重复进 alts", () => {
  const out = mergeTracks([
    track({ id: "netease:1", source: "netease", nativeId: "1" }),
    track({ id: "netease:9", source: "netease", nativeId: "9" }),
  ]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].alts, [{ provider: "netease", nativeId: "1" }]);
});

test("id 里没有冒号、也没有 nativeId 时 alts 为空", () => {
  const out = mergeTracks([track({ id: "bare", source: "local", nativeId: undefined })]);
  assert.deepEqual(out[0].alts, []);
});

test("id 里带冒号时把后半截当作原始 id", () => {
  const out = mergeTracks([track({ id: "local:/x.mp3", source: "local", nativeId: undefined })]);
  assert.deepEqual(out[0].alts, [{ provider: "local", nativeId: "/x.mp3" }]);
});

test("合并幂等：再合一次结果不变", () => {
  const once = mergeTracks([
    track({ id: "netease:1", source: "netease", nativeId: "1" }),
    track({ id: "qq:2", source: "qq", nativeId: "2" }),
    track({ id: "kugou:3", source: "kugou", nativeId: "3", title: "晴天 Live" }),
  ]);
  const twice = mergeTracks(once);
  assert.equal(twice.length, once.length);
  assert.deepEqual(
    twice.map((t) => t.sources),
    once.map((t) => t.sources),
  );
});

test("同名歌手合并，歌曲数取各家最大、封面互补", () => {
  const out = mergeArtists([
    artist({ id: "netease:1", source: "netease", count: 120 }),
    artist({ id: "qq:2", source: "qq", count: 98, cover: "https://b/2.jpg" }),
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].count, 120);
  assert.equal(out[0].cover, "https://b/2.jpg");
  assert.deepEqual(out[0].sources, ["netease", "qq"]);
});

test("同名专辑只有艺人也相同时才合并", () => {
  const out = mergeAlbums([
    album({ id: "netease:1", source: "netease" }),
    album({ id: "qq:2", source: "qq", artist: "周杰伦 / 某某" }),
    album({ id: "kugou:3", source: "kugou", artist: "别人" }),
  ]);
  assert.equal(out.length, 2);
  const merged = out.find((a) => a.sources?.length === 2);
  assert.deepEqual(merged?.sources, ["netease", "qq"]);
});

test("歌单只按 id 去重，不跨平台合并", () => {
  const out = mergePlaylists([
    playlist({ id: "netease:1", source: "netease" }),
    playlist({ id: "qq:2", source: "qq" }),
    playlist({ id: "netease:1", source: "netease" }),
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(
    out.map((p) => p.id),
    ["netease:1", "qq:2"],
  );
});
