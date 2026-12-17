import test from "node:test";
import assert from "node:assert/strict";
import {
  CROSSFADE_SECONDS,
  DEFAULT_CROSSFADE_SEC,
  normalizeCrossfadeSec,
  shouldStartCrossfade,
  crossfadeSpan,
  crossfadeGains,
  type CrossfadeReadiness,
} from "../src/features/player/crossfade.ts";

/*
 * 交叉淡化的纯计算：档位收敛、启动时机、过渡长度、等功率增益。
 * 边界都卡在「刚好到档位」「刚好不足 0.05 秒」「刚好在 [0,1] 外」，
 * 这些地方差一点就会出现切歌爆音、残影或永远不触发。
 */

const BASE: CrossfadeReadiness = {
  duration: 200,
  position: 196,
  crossfadeSec: 6,
  hasNext: true,
  isTrial: false,
  playing: true,
  busy: false,
};

function ready(patch: Partial<CrossfadeReadiness> = {}): CrossfadeReadiness {
  return { ...BASE, ...patch };
}

function assertGainsClose(actual: { out: number; in: number }, expected: { out: number; in: number }, eps = 1e-12) {
  assert.ok(Math.abs(actual.out - expected.out) <= eps, `out=${actual.out} 应接近 ${expected.out}`);
  assert.ok(Math.abs(actual.in - expected.in) <= eps, `in=${actual.in} 应接近 ${expected.in}`);
}

test("档位常量是 0/3/6/10 秒，默认 6 秒且在档位表里", () => {
  assert.deepEqual([...CROSSFADE_SECONDS], [0, 3, 6, 10]);
  assert.equal(DEFAULT_CROSSFADE_SEC, 6);
  assert.ok((CROSSFADE_SECONDS as readonly number[]).includes(DEFAULT_CROSSFADE_SEC));
});

test("normalizeCrossfadeSec：合法档位原样返回", () => {
  for (const sec of [0, 3, 6, 10]) {
    assert.equal(normalizeCrossfadeSec(sec), sec);
  }
});

test("normalizeCrossfadeSec：不在档位表里的数值回默认", () => {
  for (const bad of [1, 2.5, 4, 5, 7, 9, 10.0001, -3, -6, NaN, Infinity, -Infinity]) {
    assert.equal(normalizeCrossfadeSec(bad), DEFAULT_CROSSFADE_SEC, `数值 ${String(bad)} 应回默认`);
  }
});

test("normalizeCrossfadeSec：字符串、undefined、null、布尔、对象都回默认", () => {
  for (const bad of ["6", "3", "", undefined, null, true, false, {}, [6], new Number(6)]) {
    assert.equal(normalizeCrossfadeSec(bad), DEFAULT_CROSSFADE_SEC, `${String(bad)} 应回默认`);
  }
});

test("shouldStartCrossfade：正常播放且剩余刚好等于档位时触发", () => {
  assert.equal(shouldStartCrossfade(ready({ duration: 200, position: 194, crossfadeSec: 6 })), true);
});

test("shouldStartCrossfade：剩余小于档位时触发，越小越早", () => {
  assert.equal(shouldStartCrossfade(ready({ duration: 200, position: 196.5, crossfadeSec: 6 })), true);
  assert.equal(shouldStartCrossfade(ready({ duration: 200, position: 199.9, crossfadeSec: 6 })), true);
  assert.equal(shouldStartCrossfade(ready({ duration: 2, position: 0, crossfadeSec: 10 })), true);
});

test("shouldStartCrossfade：剩余刚超过档位一点点就不触发", () => {
  assert.equal(shouldStartCrossfade(ready({ duration: 200, position: 193.99, crossfadeSec: 6 })), false);
  assert.equal(shouldStartCrossfade(ready({ duration: 200, position: 190, crossfadeSec: 6 })), false);
});

test("shouldStartCrossfade：档位为 0 或负数不触发", () => {
  assert.equal(shouldStartCrossfade(ready({ crossfadeSec: 0 })), false);
  assert.equal(shouldStartCrossfade(ready({ crossfadeSec: -3 })), false);
  assert.equal(shouldStartCrossfade(ready({ crossfadeSec: 0, position: 199.99 })), false);
});

test("shouldStartCrossfade：试听中不触发", () => {
  assert.equal(shouldStartCrossfade(ready({ isTrial: true })), false);
  assert.equal(shouldStartCrossfade(ready({ isTrial: true, position: 199.99 })), false);
});

test("shouldStartCrossfade：忙碌时不触发", () => {
  assert.equal(shouldStartCrossfade(ready({ busy: true })), false);
  assert.equal(shouldStartCrossfade(ready({ busy: true, position: 199.99 })), false);
});

test("shouldStartCrossfade：没有下一首不触发", () => {
  assert.equal(shouldStartCrossfade(ready({ hasNext: false })), false);
  assert.equal(shouldStartCrossfade(ready({ hasNext: false, position: 199.99 })), false);
});

test("shouldStartCrossfade：未在播放时不触发", () => {
  assert.equal(shouldStartCrossfade(ready({ playing: false })), false);
  assert.equal(shouldStartCrossfade(ready({ playing: false, position: 199.99 })), false);
});

test("shouldStartCrossfade：duration 为 0、负数或非有限数时不触发", () => {
  for (const duration of [0, -0.01, -200, NaN, Infinity, -Infinity]) {
    assert.equal(shouldStartCrossfade(ready({ duration })), false, `duration=${String(duration)} 不应触发`);
  }
});

test("shouldStartCrossfade：position 为负时不触发", () => {
  assert.equal(shouldStartCrossfade(ready({ duration: 200, position: -0.001, crossfadeSec: 10 })), false);
  assert.equal(shouldStartCrossfade(ready({ duration: 200, position: -10, crossfadeSec: 10 })), false);
});

test("shouldStartCrossfade：position 到达或超过 duration 时不触发", () => {
  assert.equal(shouldStartCrossfade(ready({ duration: 200, position: 200, crossfadeSec: 10 })), false);
  assert.equal(shouldStartCrossfade(ready({ duration: 200, position: 200.01, crossfadeSec: 10 })), false);
  assert.equal(shouldStartCrossfade(ready({ duration: 200, position: 250, crossfadeSec: 10 })), false);
});

test("shouldStartCrossfade：position 非有限时不触发", () => {
  for (const position of [NaN, Infinity, -Infinity]) {
    assert.equal(shouldStartCrossfade(ready({ position })), false, `position=${String(position)} 不应触发`);
  }
});

test("crossfadeSpan：剩余比档位短时取剩余", () => {
  assert.equal(crossfadeSpan({ remainingSec: 2, crossfadeSec: 6 }), 2);
  assert.equal(crossfadeSpan({ remainingSec: 0.05, crossfadeSec: 6 }), 0.05);
  assert.equal(crossfadeSpan({ remainingSec: 9.5, crossfadeSec: 10 }), 9.5);
});

test("crossfadeSpan：剩余比档位长时取档位", () => {
  assert.equal(crossfadeSpan({ remainingSec: 10, crossfadeSec: 6 }), 6);
  assert.equal(crossfadeSpan({ remainingSec: 6, crossfadeSec: 6 }), 6);
  assert.equal(crossfadeSpan({ remainingSec: 35, crossfadeSec: 10 }), 10);
});

test("crossfadeSpan：负值或 0 归零", () => {
  assert.equal(crossfadeSpan({ remainingSec: -2, crossfadeSec: 6 }), 0);
  assert.equal(crossfadeSpan({ remainingSec: 5, crossfadeSec: -1 }), 0);
  assert.equal(crossfadeSpan({ remainingSec: -2, crossfadeSec: -1 }), 0);
  assert.equal(crossfadeSpan({ remainingSec: 0, crossfadeSec: 6 }), 0);
  assert.equal(crossfadeSpan({ remainingSec: 5, crossfadeSec: 0 }), 0);
  assert.equal(crossfadeSpan({ remainingSec: 0, crossfadeSec: 0 }), 0);
});

test("crossfadeSpan：结果小于 0.05 秒归零，刚好 0.05 秒保留", () => {
  assert.equal(crossfadeSpan({ remainingSec: 0.049, crossfadeSec: 6 }), 0);
  assert.equal(crossfadeSpan({ remainingSec: 0.001, crossfadeSec: 6 }), 0);
  assert.equal(crossfadeSpan({ remainingSec: 5, crossfadeSec: 0.049 }), 0);
  assert.equal(crossfadeSpan({ remainingSec: 5, crossfadeSec: 0.01 }), 0);
  assert.equal(crossfadeSpan({ remainingSec: 0.049, crossfadeSec: 0.05 }), 0, "取小后是 0.049，仍不足 0.05");
  assert.equal(crossfadeSpan({ remainingSec: 0.05, crossfadeSec: 0.05 }), 0.05);
  assert.equal(crossfadeSpan({ remainingSec: 5, crossfadeSec: 0.05 }), 0.05);
  assert.equal(crossfadeSpan({ remainingSec: 0.05, crossfadeSec: 6 }), 0.05);
});

test("crossfadeSpan：剩余或档位非有限时按 0 处理", () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.equal(crossfadeSpan({ remainingSec: bad, crossfadeSec: 6 }), 0, `remaining=${String(bad)}`);
    assert.equal(crossfadeSpan({ remainingSec: 5, crossfadeSec: bad }), 0, `sec=${String(bad)}`);
    assert.equal(crossfadeSpan({ remainingSec: bad, crossfadeSec: bad }), 0, `both=${String(bad)}`);
  }
});

test("crossfadeGains：t=0 旧 deck 满、新 deck 静音", () => {
  assert.deepEqual(crossfadeGains(0), { out: 1, in: 0 });
});

test("crossfadeGains：t=1 旧 deck 静音、新 deck 满", () => {
  const g = crossfadeGains(1);
  assert.ok(Math.abs(g.out) < 1e-12, `t=1 的 out 应接近 0，实际 ${g.out}`);
  assert.ok(Math.abs(g.in - 1) < 1e-12, `t=1 的 in 应接近 1，实际 ${g.in}`);
});

test("crossfadeGains：t=0.5 两边各约 0.70710678（精度 1e-6）", () => {
  const g = crossfadeGains(0.5);
  assert.ok(Math.abs(g.out - 0.70710678) < 1e-6, `out=${g.out}`);
  assert.ok(Math.abs(g.in - 0.70710678) < 1e-6, `in=${g.in}`);
  assert.ok(Math.abs(g.out - Math.SQRT1_2) < 1e-12);
  assert.ok(Math.abs(g.in - Math.SQRT1_2) < 1e-12);
});

test("crossfadeGains：小于 0 的 t 夹到 0", () => {
  assert.deepEqual(crossfadeGains(-0.001), { out: 1, in: 0 });
  assert.deepEqual(crossfadeGains(-1), { out: 1, in: 0 });
  assert.deepEqual(crossfadeGains(-Infinity), { out: 1, in: 0 });
});

test("crossfadeGains：大于 1 的 t 夹到 1", () => {
  const expected = crossfadeGains(1);
  for (const over of [1.001, 1.5, 2, 100, Infinity]) {
    assertGainsClose(crossfadeGains(over), expected);
  }
});

test("crossfadeGains：NaN 视作 0", () => {
  assert.deepEqual(crossfadeGains(NaN), { out: 1, in: 0 });
});

test("crossfadeGains：样本点上 out² + in² 恒为 1，且两路都在 [0,1]", () => {
  const samples = [0, 0.01, 0.05, 0.1, 0.2, 0.25, 0.333, 0.5, 0.618, 0.75, 0.8, 0.9, 0.95, 0.99, 1];
  for (const t of samples) {
    const g = crossfadeGains(t);
    const power = g.out * g.out + g.in * g.in;
    assert.ok(Math.abs(power - 1) < 1e-12, `t=${t} 时 out²+in²=${power} 应约等于 1`);
    assert.ok(g.out >= 0 && g.out <= 1, `t=${t} 时 out=${g.out} 越界`);
    assert.ok(g.in >= 0 && g.in <= 1, `t=${t} 时 in=${g.in} 越界`);
  }
});

test("crossfadeGains：随 t 增大 out 严格递减、in 严格递增", () => {
  const samples = [0, 0.05, 0.15, 0.25, 0.375, 0.5, 0.625, 0.75, 0.85, 0.95, 1];
  const gains = samples.map((t) => crossfadeGains(t));
  for (let i = 1; i < gains.length; i += 1) {
    assert.ok(gains[i].out < gains[i - 1].out, `t=${samples[i]} 时 out 应继续下降`);
    assert.ok(gains[i].in > gains[i - 1].in, `t=${samples[i]} 时 in 应继续上升`);
  }
});
