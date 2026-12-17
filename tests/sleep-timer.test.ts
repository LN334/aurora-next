import { register } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";

/*
 * 睡眠定时的纯计算：状态构造、到点边界、剩余时间与显示格式。
 * 只在 Node 里验证 sleepCore；zustand store、计时器、切歌监听与菜单组件不在这里加载。
 * 先注册 tests/hooks.mjs，再动态引入被测模块（与其他 node --test 用例同一套写法）。
 */
register("./hooks.mjs", import.meta.url);

const {
  SLEEP_MINUTES,
  offState,
  durationState,
  endOfTrackState,
  checkExpiry,
  remainingMs,
  formatRemaining,
} = await import("../src/features/player/sleepCore.ts");

const NOW = 1_700_000_000_000;
const MIN = 60_000;

/* ── 状态构造 ─────────────────────────────── */

test("SLEEP_MINUTES 是三档：15 / 30 / 60 分钟", () => {
  assert.deepEqual([...SLEEP_MINUTES], [15, 30, 60]);
});

test("offState：无截止时间、无曲目；每次返回新对象，改不脏默认值", () => {
  const s = offState();
  assert.deepEqual(s, { mode: "off", endsAt: null, trackId: null });
  s.endsAt = 123;
  s.trackId = "被调用方改掉";
  assert.deepEqual(offState(), { mode: "off", endsAt: null, trackId: null });
  assert.notEqual(offState(), offState());
});

test("durationState：endsAt = now + minutes * 60000，三档都算对且不记 trackId", () => {
  for (const minutes of SLEEP_MINUTES) {
    const s = durationState(minutes, NOW);
    assert.deepEqual(s, { mode: "duration", endsAt: NOW + minutes * MIN, trackId: null });
  }
  assert.equal(durationState(15, NOW).endsAt, NOW + 900_000);
  assert.equal(durationState(30, NOW).endsAt, NOW + 1_800_000);
  assert.equal(durationState(60, NOW).endsAt, NOW + 3_600_000);
  // now 带零头、分钟带小数也按同一公式，不截断成整秒或整分钟。
  assert.equal(durationState(0.5, NOW + 123).endsAt, NOW + 123 + 30_000);
});

test("endOfTrackState：只记下曲目 id，不设截止时间", () => {
  assert.deepEqual(endOfTrackState("netease:42"), { mode: "endOfTrack", endsAt: null, trackId: "netease:42" });
  assert.equal(endOfTrackState("").trackId, "");
  assert.equal(endOfTrackState("").endsAt, null);
});

/* ── 到点判定 ─────────────────────────────── */

test("checkExpiry：duration 到点前 1ms 不过期，原样返回同一个 state 且不修改入参", () => {
  const s = Object.freeze(durationState(15, NOW));
  const ends = NOW + 15 * MIN;
  const justBefore = checkExpiry(s, ends - 1);
  assert.equal(justBefore.expired, false);
  assert.equal(justBefore.state, s);
  // 刚设定那一刻也远未到点。
  assert.equal(checkExpiry(s, NOW).expired, false);
  assert.deepEqual(s, { mode: "duration", endsAt: ends, trackId: null });
});

test("checkExpiry：now 刚好等于 endsAt 就算到点，返回全新的 off 状态", () => {
  const s = durationState(30, NOW);
  const exact = checkExpiry(s, s.endsAt);
  assert.equal(exact.expired, true);
  assert.deepEqual(exact.state, { mode: "off", endsAt: null, trackId: null });
  assert.notEqual(exact.state, s);
});

test("checkExpiry：过点后仍过期，同一 state 反复判定结果稳定", () => {
  const s = Object.freeze(durationState(15, NOW));
  const ends = NOW + 15 * MIN;
  const over = checkExpiry(s, ends + 2500);
  assert.equal(over.expired, true);
  assert.deepEqual(over.state, offState());
  assert.equal(checkExpiry(s, ends + 1).expired, true);
  // 纯函数：判定完入参仍原样，可以再次使用。
  assert.deepEqual(s, { mode: "duration", endsAt: ends, trackId: null });
});

test("checkExpiry：off 与 endOfTrack 不看时钟，永不过期并原样返回", () => {
  const off = Object.freeze(offState());
  for (const t of [0, NOW, NOW + 12 * 3_600_000, Number.MAX_SAFE_INTEGER]) {
    const r = checkExpiry(off, t);
    assert.equal(r.expired, false);
    assert.equal(r.state, off);
  }
  const eot = Object.freeze(endOfTrackState("local:a"));
  const r = checkExpiry(eot, NOW + 24 * 3_600_000);
  assert.equal(r.expired, false);
  assert.equal(r.state, eot);
});

/* ── 剩余时间 ─────────────────────────────── */

test("remainingMs：duration 返回到点前的剩余毫秒，到点与过点都贴地到 0", () => {
  const s = durationState(15, NOW);
  const ends = NOW + 15 * MIN;
  assert.equal(remainingMs(s, NOW), 900_000);
  assert.equal(remainingMs(s, NOW + 28_000), 872_000);
  assert.equal(remainingMs(s, ends - 1), 1);
  assert.equal(remainingMs(s, ends), 0);
  assert.equal(remainingMs(s, ends + 99_999), 0);
});

test("remainingMs：off 与 endOfTrack 没有倒计时，一律 null", () => {
  assert.equal(remainingMs(offState(), NOW), null);
  assert.equal(remainingMs(offState(), NOW + 3_600_000), null);
  assert.equal(remainingMs(endOfTrackState("x"), NOW), null);
  assert.equal(remainingMs(endOfTrackState("x"), NOW + 123_456), null);
});

/* ── 显示格式 ─────────────────────────────── */

test("formatRemaining：0 显示 0:00，不足 1 秒向上取整成 1 秒", () => {
  assert.equal(formatRemaining(0), "0:00");
  assert.equal(formatRemaining(1), "0:01");
  assert.equal(formatRemaining(999), "0:01");
  assert.equal(formatRemaining(1000), "0:01");
  assert.equal(formatRemaining(1001), "0:02");
});

test("formatRemaining：按总秒数向上取整再拆时分，59999ms 进位成 1:00 而不是 0:60", () => {
  assert.equal(formatRemaining(59_000), "0:59");
  assert.equal(formatRemaining(59_001), "1:00");
  assert.equal(formatRemaining(59_999), "1:00");
  assert.equal(formatRemaining(60_000), "1:00");
  assert.equal(formatRemaining(60_001), "1:01");
  assert.equal(formatRemaining(872_000), "14:32");
  assert.equal(formatRemaining(872_001), "14:33");
});

test("formatRemaining：满 1 小时显示 h:mm:ss，分与秒补零；跨过 1 小时也正确进位", () => {
  assert.equal(formatRemaining(3_599_000), "59:59");
  assert.equal(formatRemaining(3_599_001), "1:00:00");
  assert.equal(formatRemaining(3_600_000), "1:00:00");
  assert.equal(formatRemaining(3_600_001), "1:00:01");
  assert.equal(formatRemaining(3_725_000), "1:02:05");
  assert.equal(formatRemaining(4_265_000), "1:11:05");
  assert.equal(formatRemaining(36_000_000), "10:00:00");
});

test("formatRemaining：负数与非有限数安全回退到 0:00", () => {
  assert.equal(formatRemaining(-1), "0:00");
  assert.equal(formatRemaining(-90_000), "0:00");
  assert.equal(formatRemaining(Number.NaN), "0:00");
  assert.equal(formatRemaining(Number.POSITIVE_INFINITY), "0:00");
});

/* ── 串起来：设定 → 倒数显示 → 到点 ─────────── */

test("15 分钟档：设定时 15:00，过 28 秒显示 14:32，最后一秒显示 0:01，到点过期并归零", () => {
  const s = durationState(15, NOW);
  const ends = NOW + 15 * MIN;
  assert.equal(formatRemaining(remainingMs(s, NOW) ?? 0), "15:00");
  assert.equal(formatRemaining(remainingMs(s, NOW + 28_000) ?? 0), "14:32");
  assert.equal(formatRemaining(remainingMs(s, ends - 1) ?? 0), "0:01");
  assert.equal(checkExpiry(s, ends - 1).expired, false);
  const done = checkExpiry(s, ends);
  assert.equal(done.expired, true);
  assert.deepEqual(done.state, offState());
  assert.equal(formatRemaining(remainingMs(s, ends) ?? 0), "0:00");
});
