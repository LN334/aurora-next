import { register } from "node:module";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, extname, resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";

/*
 * electron/ 内部互引不写 .ts 扩展名，Node 直跑却要求扩展名；
 * 解析兜底在 tests/hooks.mjs（register 直传 hooks 对象在这版 Node 上不认）。
 */
register("./hooks.mjs", import.meta.url);

/* register 之后才能动态引入被测链（顶层静态 import 会抢在兜底生效前解析）。 */
const { qrcToEnhancedLrc } = await import("../electron/pure/qrc.ts");
const { ttmlToLrc, vttToLrc } = await import("../electron/pure/subtitle.ts");
const { findLocalLyricFile, readLocalLyric } = await import("../electron/local/lyric-files.ts");

test("qrc 的字偏移按行头相加，不是绝对时间", () => {
  const out = qrcToEnhancedLrc("[1000,2000]你(0,500)好(500,600)世(1100,400)界");
  assert.equal(out, "[00:01.000]你<00:01.500>好<00:02.100>世<00:02.500>界");
});

test("没有逐字字段的 qrc 行降级成普通 LRC", () => {
  const out = qrcToEnhancedLrc("[2000,3000]纯行级");
  assert.equal(out, "[00:02.000]纯行级");
});

test("qrc 首字标签时间回行头，偏移非零也不另起一行", () => {
  const out = qrcToEnhancedLrc("[1000,2000]你(50,500)好(600,600)");
  assert.equal(out, "[00:01.000]你<00:01.600>好");
});

test("vtt 只收 cue 正文，时间戳换算成 LRC", () => {
  const vtt = [
    "WEBVTT",
    "",
    "NOTE 这是注释",
    "没有时间戳的注释行",
    "",
    "00:00:01.000 --> 00:00:04.000",
    "第一句",
    "",
    "00:01:02.500 --> 00:01:05.000",
    "第二句 <c.lime>带标签</c>",
    "",
  ].join("\n");
  assert.equal(vttToLrc(vtt), "[00:01.000]第一句\n[01:02.500]第二句 带标签");
});

test("vtt 的 cue 标识行（id）不收进歌词", () => {
  const vtt = "WEBVTT\n\ncue-1\n00:00:01.000 --> 00:00:04.000\n第一句";
  assert.equal(vttToLrc(vtt), "[00:01.000]第一句");
});

test("ttml 读 begin 属性并还原转义", () => {
  const ttml = [
    '<?xml version="1.0"?>',
    "<tt><body><div>",
    '<p begin="00:00:01.500" end="00:00:04.000">A &amp; B</p>',
    '<p begin="5.25s" end="8s">第二行<br/>下半句</p>',
    "</div></body></tt>",
  ].join("\n");
  assert.equal(ttmlToLrc(ttml), "[00:01.500]A & B\n[00:05.250]第二行 下半句");
});

/** 造一份加密 KRC：与 decryptKrc 的密钥一致（酷狗社区公开密钥）。 */
const KRC_KEY = Buffer.from([
  0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
]);
function encryptKrc(plain: string): string {
  const body = Buffer.from(deflateSync(Buffer.from(plain, "utf8")));
  for (let i = 0; i < body.length; i += 1) body[i] ^= KRC_KEY[i % KRC_KEY.length];
  return Buffer.concat([Buffer.from("krc1"), body]).toString("base64");
}

function withTmpDir(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aurora-lyric-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content, "utf8");
    }
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("同目录同名歌词文件按扩展名优先级找", () => {
  withTmpDir(
    { "歌.flac": "", "歌.lrc": "[00:01.00]第一句", "歌.krc": "[1000,3000]另一份" },
    (dir) => {
      assert.equal(findLocalLyricFile(path.join(dir, "歌.flac")), path.join(dir, "歌.lrc"));
    },
  );
});

test("只有 krc 时也能找到", () => {
  withTmpDir({ "歌.flac": "", "歌.krc": "[1000,3000]<0,500,0>你<500,600,0>好" }, (dir) => {
    assert.equal(findLocalLyricFile(path.join(dir, "歌.flac")), path.join(dir, "歌.krc"));
  });
});

test("没有任何歌词文件返回 null", () => {
  withTmpDir({ "歌.flac": "" }, (dir) => {
    assert.equal(findLocalLyricFile(path.join(dir, "歌.flac")), null);
  });
});

test("readLocalLyric：lrc 原文透传、明文 krc 转增强 LRC", () => {
  withTmpDir({ "a.flac": "", "a.lrc": "[00:01.00]第一句" }, (dir) => {
    assert.deepEqual(readLocalLyric(path.join(dir, "a.flac")), {
      lrc: "[00:01.00]第一句",
      translation: null,
    });
  });
  withTmpDir({ "b.flac": "", "b.krc": "[1000,3000]<0,500,0>你<500,600,0>好" }, (dir) => {
    assert.equal(readLocalLyric(path.join(dir, "b.flac"))?.lrc, "[00:01.000]你<00:01.500>好");
  });
});

test("readLocalLyric：加密 krc 先解密再转", () => {
  const encrypted = encryptKrc("[1000,3000]<0,500,0>你<500,600,0>好");
  withTmpDir({ "c.flac": "", "c.krc": encrypted }, (dir) => {
    assert.equal(readLocalLyric(path.join(dir, "c.flac"))?.lrc, "[00:01.000]你<00:01.500>好");
  });
});

test("readLocalLyric：yrc 与 vtt 都能识别", () => {
  withTmpDir({ "d.flac": "", "d.yrc": "[1000,2000](1000,500,0)你(1500,500,0)好" }, (dir) => {
    assert.equal(readLocalLyric(path.join(dir, "d.flac"))?.lrc, "[00:01.000]你<00:01.500>好");
  });
  withTmpDir({ "e.flac": "", "e.vtt": "WEBVTT\n\n00:00:02.000 --> 00:00:05.000\n一句" }, (dir) => {
    assert.equal(readLocalLyric(path.join(dir, "e.flac"))?.lrc, "[00:02.000]一句");
  });
});

test("readLocalLyric：乱码文件按没有歌词处理", () => {
  withTmpDir({ "f.flac": "", "f.lrc": "\uFFFD\uFFFD\uFFFD" }, (dir) => {
    assert.equal(readLocalLyric(path.join(dir, "f.flac")), null);
  });
});
