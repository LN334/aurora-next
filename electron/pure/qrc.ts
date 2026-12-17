import { neutralize, stamp } from "./enhanced-lrc";

/**
 * QQ 音乐的明文逐字歌词（qrc）→ 增强 LRC。
 *
 * qrc 的一行是「[行开始,行时长]字(相对偏移,时长)字(相对偏移,时长)…」，
 * 括号标签跟在字后面、描述它前面的字，偏移以行头为原点。
 * 转成渲染层认的增强 LRC：首字不写标签（它的时间就是行时间）。
 */

/** 一行 qrc：「[行开始,行时长]片段…」。 */
const QRC_LINE = /^\[(\d+),(\d+)\](.*)$/;
/** 一个字：「文本(相对偏移,时长)」，文本取到左括号。 */
const QRC_WORD = /([^(]*)\((\d+),(\d+)\)/g;

export function qrcToEnhancedLrc(qrc: string): string {
  if (!qrc) return "";
  const out: string[] = [];

  for (const raw of qrc.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("{")) continue;
    const head = QRC_LINE.exec(line);
    if (!head) continue;

    const lineStart = Number(head[1]);
    const body = head[3] ?? "";

    const words: Array<{ start: number; duration: number; text: string }> = [];
    QRC_WORD.lastIndex = 0;
    let match: RegExpExecArray | null;
    let lastEnd = 0;
    while ((match = QRC_WORD.exec(body)) !== null) {
      /* exec 失败时 lastIndex 会归零，所以每次成功后先记下扫描位置。 */
      lastEnd = QRC_WORD.lastIndex;
      const text = neutralize(match[1] ?? "");
      if (!text) continue;
      words.push({ start: lineStart + Number(match[2]), duration: Number(match[3]), text });
    }

    if (words.length === 0) {
      const plain = neutralize(body).trim();
      if (plain) out.push("[" + stamp(lineStart) + "]" + plain);
      continue;
    }

    /* 最后一个标签之后没带标签的字：从上一个字结束处开始。 */
    const tail = neutralize(body.slice(lastEnd)).trim();
    if (tail) {
      const prev = words[words.length - 1];
      words.push({ start: prev.start + prev.duration, duration: 0, text: tail });
    }

    /* 第一个字回到行时间：偏移偶尔与行头差几毫秒，不该另起一行。 */
    words[0].start = lineStart;
    const rendered = words
      .map((word, index) => (index === 0 ? word.text : "<" + stamp(word.start) + ">" + word.text))
      .join("");
    out.push("[" + stamp(lineStart) + "]" + rendered);
  }

  return out.join("\n");
}
