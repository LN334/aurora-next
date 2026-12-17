import { register } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";

/*
 * 洗牌袋纯函数：去重 → Fisher–Yates 洗牌 → 剔除当前曲 → 按可播集合取下一首。
 * 按项目测试惯例先 register tests/hooks.mjs 再动态引入被测模块；shuffle.ts 自身无外部依赖。
 * 确定性用例里的 rng 用恒定值或线性序列，期望顺序按 Fisher–Yates（从后往前，j=floor(r*(i+1))）手算。
 */
register("./hooks.mjs", import.meta.url);

const { shuffleIds, createShuffleBag, takeFromBag, bagHasNext } = await import("../src/features/player/shuffle.ts");

const constantRng = (value: number): (() => number) => () => value;

test("shuffleIds：空数组与单元素不调用 rng，返回新数组且不改入参", () => {
  let calls = 0;
  const counting = () => {
    calls += 1;
    return 0.5;
  };
  const empty: string[] = [];
  const emptyOut = shuffleIds(empty, counting);
  assert.deepEqual(emptyOut, []);
  assert.notStrictEqual(emptyOut, empty);
  const single = ["only"];
  const singleOut = shuffleIds(single, counting);
  assert.deepEqual(singleOut, ["only"]);
  assert.notStrictEqual(singleOut, single);
  assert.deepEqual(single, ["only"]);
  assert.equal(calls, 0);
});

test("shuffleIds：去重保留首次出现顺序；rng 接近 1 时不交换且不改入参", () => {
  const ids = ["b", "a", "b", "c", "a", "b"];
  const before = [...ids];
  // 去重后 [b, a, c]；rng=0.999999 时每一步 j=i：i=2 → floor(2.999997)=2，i=1 → floor(1.999998)=1
  const out = shuffleIds(ids, constantRng(0.999999));
  assert.deepEqual(out, ["b", "a", "c"]);
  assert.equal(new Set(out).size, out.length);
  assert.deepEqual(ids, before);
  assert.notStrictEqual(out, ids);
});

test("shuffleIds：恒定 rng=0.5 时得到精确顺序（n=4）且不改入参", () => {
  const ids = ["a", "b", "c", "d"];
  const before = [...ids];
  // i=3: j=floor(0.5*4)=2 → a b d c
  // i=2: j=floor(0.5*3)=1 → a d b c
  // i=1: j=floor(0.5*2)=1 → 不变
  const out = shuffleIds(ids, constantRng(0.5));
  assert.deepEqual(out, ["a", "d", "b", "c"]);
  assert.deepEqual(ids, before);
  assert.notStrictEqual(out, ids);
});

test("shuffleIds：线性 rng 序列驱动 Fisher–Yates 的每一步，精确顺序且只调用 n-1 次", () => {
  const seq = [0, 0.99, 0.5, 0.25];
  let step = 0;
  const rng = () => {
    assert.ok(step < seq.length, `rng 第 ${step + 1} 次调用超出预期（应为 ${seq.length} 次）`);
    const value = seq[step];
    step += 1;
    return value;
  };
  const ids = ["a", "b", "c", "d", "e"];
  const before = [...ids];
  // i=4: r=0    → j=floor(0*5)=0      → e b c d a
  // i=3: r=0.99 → j=floor(0.99*4)=3   → e b c d a（与自身交换）
  // i=2: r=0.5  → j=floor(0.5*3)=1    → e c b d a
  // i=1: r=0.25 → j=floor(0.25*2)=0   → c e b d a
  const out = shuffleIds(ids, rng);
  assert.deepEqual(out, ["c", "e", "b", "d", "a"]);
  assert.equal(step, 4);
  assert.deepEqual(ids, before);
});

test("shuffleIds：rng=0 时每步换到袋首；rng 越界或非有限时不抛异常、不丢元素", () => {
  const base = ["a", "b", "c", "d"];
  // rng=0：i=3 换 d↔a → d b c a；i=2 换 c↔d → c b d a；i=1 换 b↔c → b c d a
  assert.deepEqual(shuffleIds(base, constantRng(0)), ["b", "c", "d", "a"]);
  for (const bad of [1, 2, 1.5, -1, 0.5, NaN, Infinity, -Infinity]) {
    const out = shuffleIds(base, constantRng(bad));
    assert.equal(out.length, base.length, `rng=${String(bad)} 时长度应保持不变`);
    assert.deepEqual([...out].sort(), [...base].sort(), `rng=${String(bad)} 时应为原元素的一个排列`);
    assert.ok(out.every((id) => typeof id === "string"), `rng=${String(bad)} 时不应混入非字符串/undefined`);
  }
  // 上界 1 视作最右端（j=i 不交换）；负数与非有限值视作 0。
  for (const high of [1, 2, 1.5]) {
    assert.deepEqual(shuffleIds(base, constantRng(high)), ["a", "b", "c", "d"], `rng=${high} 应不交换`);
  }
  for (const zeroLike of [-1, NaN, Infinity, -Infinity]) {
    assert.deepEqual(shuffleIds(base, constantRng(zeroLike)), ["b", "c", "d", "a"], `rng=${String(zeroLike)} 应按 0 处理`);
  }
});

test("不传 rng 时默认走 Math.random（临时替换验证并恢复）；真实随机源也始终是排列", () => {
  const original = Math.random;
  Math.random = () => 0.5;
  try {
    assert.deepEqual(shuffleIds(["a", "b", "c", "d"]), ["a", "d", "b", "c"]);
    // 去重 [a, b, c, d]，去当前 b → [a, c, d]：i=2: j=floor(1.5)=1 → a d c；i=1: j=1 → 不变
    assert.deepEqual(createShuffleBag(["a", "b", "c", "d", "a"], "b"), ["a", "d", "c"]);
  } finally {
    Math.random = original;
  }
  assert.strictEqual(Math.random, original);
  for (let round = 0; round < 50; round += 1) {
    const out = shuffleIds(["a", "b", "c", "d", "e"]);
    assert.equal(out.length, 5);
    assert.deepEqual([...out].sort(), ["a", "b", "c", "d", "e"]);
  }
});

test("createShuffleBag：去重并剔除当前曲（currentId 在队列里重复出现也全部剔除）", () => {
  let calls = 0;
  const rng = () => {
    calls += 1;
    return 0.5;
  };
  const queueIds = ["a", "b", "c", "d", "a", "b"];
  const before = [...queueIds];
  // 去重、去当前 b 后为 [a, c, d]：i=2: j=floor(0.5*3)=1 → a d c；i=1: j=floor(0.5*2)=1 → 不变
  const bag = createShuffleBag(queueIds, "b", rng);
  assert.deepEqual(bag, ["a", "d", "c"]);
  assert.ok(!bag.includes("b"));
  assert.equal(new Set(bag).size, bag.length);
  assert.equal(calls, 2);
  assert.deepEqual(queueIds, before);
});

test("createShuffleBag：currentId 为 null 时只去重不剔除，结果与 shuffleIds 一致", () => {
  const queueIds = ["x", "y", "x", "z"];
  // 去重 [x, y, z]：i=2: j=floor(0.5*3)=1 → x z y；i=1: j=floor(0.5*2)=1 → 不变
  const bag = createShuffleBag(queueIds, null, constantRng(0.5));
  assert.deepEqual(bag, ["x", "z", "y"]);
  assert.deepEqual(shuffleIds(queueIds, constantRng(0.5)), ["x", "z", "y"]);
  assert.deepEqual(createShuffleBag(queueIds, null, constantRng(0.5)), bag);
});

test("createShuffleBag：currentId 不在队列里时不影响洗牌结果", () => {
  // [a, b, c]：i=2: j=floor(0.5*3)=1 → a c b；i=1: j=1 → 不变
  const bag = createShuffleBag(["a", "b", "c"], "ghost", constantRng(0.5));
  assert.deepEqual(bag, ["a", "c", "b"]);
  assert.deepEqual(shuffleIds(["a", "b", "c"], constantRng(0.5)), ["a", "c", "b"]);
});

test("createShuffleBag：空队列、仅当前曲、全为当前曲 → 空袋；单曲非当前 → 单元素且都不调用 rng", () => {
  let calls = 0;
  const rng = () => {
    calls += 1;
    return 0.5;
  };
  assert.deepEqual(createShuffleBag([], null, rng), []);
  assert.deepEqual(createShuffleBag([], "a", rng), []);
  assert.deepEqual(createShuffleBag(["a", "a"], "a", rng), []);
  assert.deepEqual(createShuffleBag(["only"], "other", rng), ["only"]);
  assert.deepEqual(createShuffleBag(["a", "a", "a"], null, rng), ["a"]);
  assert.equal(calls, 0);
});

test("createShuffleBag：返回新数组、不改入参", () => {
  const queueIds = ["a", "b", "a", "c", "b"];
  const before = [...queueIds];
  // 去重、去当前 a 后为 [b, c]：i=1: j=floor(0.5*2)=1 → 不交换
  const bag = createShuffleBag(queueIds, "a", constantRng(0.5));
  assert.deepEqual(bag, ["b", "c"]);
  assert.deepEqual(queueIds, before);
  assert.notStrictEqual(bag, queueIds);
});

test("takeFromBag：按袋顺序跳过不在 availableIds 的 id，返回删掉被跳过项与 pick 的新袋", () => {
  const bag = ["a", "b", "c", "d", "e"];
  const before = [...bag];
  const available = new Set(["c", "d", "e"]);
  const res = takeFromBag(bag, available, null);
  assert.deepEqual(res, { pick: "c", bag: ["d", "e"] });
  assert.deepEqual(bag, before);
  assert.notStrictEqual(res.bag, bag);
  assert.deepEqual([...available], ["c", "d", "e"]);
});

test("takeFromBag：跳过 avoidId（即使它就在 availableIds 里），取第一个既不在 avoidId 又可播的 id", () => {
  const bag = ["a", "b", "c", "d"];
  const available = new Set(["a", "b", "c", "d"]);
  const avoided = takeFromBag(bag, available, "a");
  assert.deepEqual(avoided, { pick: "b", bag: ["c", "d"] });
  // 对照：不避开时同一袋会取 a
  const plain = takeFromBag(bag, available, null);
  assert.deepEqual(plain, { pick: "a", bag: ["b", "c", "d"] });
  assert.deepEqual(bag, ["a", "b", "c", "d"]);
});

test("takeFromBag：连续取歌时，pick 之后尚未扫描的不可播项保留，扫到它时才随跳过项删除", () => {
  const bag = ["a", "b", "c", "d"];
  const available = new Set(["a", "b", "d"]); // c 当前不可播
  const r1 = takeFromBag(bag, available, null);
  assert.deepEqual(r1, { pick: "a", bag: ["b", "c", "d"] }); // c 在 pick 之后，保留
  const r2 = takeFromBag(r1.bag, available, null);
  assert.deepEqual(r2, { pick: "b", bag: ["c", "d"] }); // c 仍在 pick 之后，保留
  const r3 = takeFromBag(r2.bag, available, null);
  assert.deepEqual(r3, { pick: "d", bag: [] }); // 扫到 c：不可播被跳过，d 被取走
  const r4 = takeFromBag(r3.bag, available, null);
  assert.deepEqual(r4, { pick: null, bag: [] });
  assert.deepEqual(bag, ["a", "b", "c", "d"]); // 每一步都不改原始袋
});

test("takeFromBag：pick 为 null 表示袋中无可播项，bag 去掉全部无效项并返回新的空数组", () => {
  const bag = ["a", "b", "c"];
  const before = [...bag];
  const noneAvailable = takeFromBag(bag, ["x", "y"], null);
  assert.deepEqual(noneAvailable, { pick: null, bag: [] });
  assert.notStrictEqual(noneAvailable.bag, bag);
  assert.deepEqual(bag, before);
  // 唯一可播的 b 正是 avoidId：被跳过，最终全部项都被跳过 → 袋清空
  const onlyAvoided = takeFromBag(bag, ["b"], "b");
  assert.deepEqual(onlyAvoided, { pick: null, bag: [] });
  assert.deepEqual(bag, before);
});

test("takeFromBag：空袋、空 availableIds、未知 id 都安全返回 pick null 与空袋", () => {
  assert.deepEqual(takeFromBag([], ["a"], null), { pick: null, bag: [] });
  assert.deepEqual(takeFromBag(["a", "b"], [], null), { pick: null, bag: [] });
  assert.deepEqual(takeFromBag(["a", "b"], new Set<string>(), "a"), { pick: null, bag: [] });
  assert.deepEqual(takeFromBag(["ghost", "phantom"], ["a", "b"], null), { pick: null, bag: [] });
  assert.deepEqual(takeFromBag([], [], null), { pick: null, bag: [] });
});

test("takeFromBag：availableIds 接受 Set、数组与生成器，且入参不被修改", () => {
  const bag = ["a", "b", "c", "d"];
  // a 不在 available 被跳过 → pick b，剩 [c, d]
  const fromSet = takeFromBag(bag, new Set(["b", "c"]), null);
  assert.deepEqual(fromSet, { pick: "b", bag: ["c", "d"] });
  // a、b 都不在 available → pick c，剩 [d]
  const arr = ["c", "d"];
  const arrBefore = [...arr];
  const fromArray = takeFromBag(bag, arr, null);
  assert.deepEqual(fromArray, { pick: "c", bag: ["d"] });
  assert.deepEqual(arr, arrBefore);
  // 生成器只被物化一次，同样可用
  function* gen() {
    yield "d";
  }
  const fromGen = takeFromBag(bag, gen(), null);
  assert.deepEqual(fromGen, { pick: "d", bag: [] });
  assert.deepEqual(takeFromBag(["unknown", "b"], new Set(["b"]), null), { pick: "b", bag: [] });
  assert.deepEqual(bag, ["a", "b", "c", "d"]);
});

test("takeFromBag：相同入参重复调用结果相同、不消费入参，返回的袋每次都是新数组", () => {
  const bag = ["x", "y", "z"];
  const available = new Set(["y", "z"]);
  const first = takeFromBag(bag, available, "z");
  // x 不在 available 被跳过；y 可播且不是 avoidId → pick y，剩 [z]（z 在 pick 之后尚未扫描，保留）
  assert.deepEqual(first, { pick: "y", bag: ["z"] });
  const second = takeFromBag(bag, available, "z");
  assert.deepEqual(second, { pick: "y", bag: ["z"] });
  assert.deepEqual(first, second);
  assert.notStrictEqual(first.bag, second.bag);
  assert.deepEqual(bag, ["x", "y", "z"]);
});

test("bagHasNext：有可播下一首的各分支都返回 true", () => {
  assert.equal(bagHasNext(["a", "b", "c"], ["b", "c"], null), true);
  assert.equal(bagHasNext(["a", "b"], ["a", "b"], "a"), true);
  assert.equal(bagHasNext(["a", "b", "c"], ["c"], null), true);
  assert.equal(bagHasNext(["a", "b"], new Set(["b"]), "a"), true);
  assert.equal(bagHasNext(["a"], ["a"], "b"), true);
});

test("bagHasNext：空袋、空 available、只有 avoidId 可播或全是未知 id 时返回 false", () => {
  assert.equal(bagHasNext([], ["a"], null), false);
  assert.equal(bagHasNext(["a", "b"], [], null), false);
  assert.equal(bagHasNext(["a", "b"], new Set<string>(), "a"), false);
  assert.equal(bagHasNext(["a", "b"], ["a"], "a"), false);
  assert.equal(bagHasNext(["a"], ["a"], "a"), false);
  assert.equal(bagHasNext(["ghost"], ["a"], null), false);
  assert.equal(bagHasNext(["a", "b"], ["z"], null), false);
  assert.equal(bagHasNext(["ghost"], new Set(["ghost"]), "ghost"), false);
});

test("bagHasNext：只查询不消费——多次调用结果不变、bag 不被修改；取走唯一可播项后变 false", () => {
  const bag = ["a", "b", "c"];
  const before = [...bag];
  const available = new Set(["b"]);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(bagHasNext(bag, available, null), true);
    assert.deepEqual(bag, before);
  }
  const res = takeFromBag(bag, available, null);
  assert.deepEqual(res, { pick: "b", bag: ["c"] });
  assert.deepEqual(bag, before); // takeFromBag 同样是纯函数，不消费原袋
  assert.equal(bagHasNext(res.bag, available, null), false);
  assert.equal(bagHasNext(bag, available, "b"), false); // a 不可播、b 被避开、c 不可播
  assert.equal(bagHasNext(bag, new Set(["a", "b", "c"]), "b"), true);
});

test("bagHasNext 与 takeFromBag 的 pick !== null 在各种组合下完全一致（245 组）", () => {
  const bags = [[], ["a"], ["a", "b", "c"], ["c", "a", "b"], ["a", "a"], ["x", "a", "y"], ["ghost"]];
  const availables = [[], ["a"], ["b"], ["a", "b", "c"], ["z"], ["c", "b"], ["ghost", "a"]];
  const avoids: (string | null)[] = [null, "a", "b", "z", "ghost"];
  let checked = 0;
  for (const bag of bags) {
    for (const available of availables) {
      for (const avoidId of avoids) {
        checked += 1;
        const before = [...bag];
        const res = takeFromBag(bag, new Set(available), avoidId);
        const has = bagHasNext(bag, new Set(available), avoidId);
        const label = `bag=${JSON.stringify(bag)} available=${JSON.stringify(available)} avoid=${String(avoidId)}`;
        assert.equal(has, res.pick !== null, `bagHasNext 应与 takeFromBag().pick 一致：${label}`);
        assert.deepEqual(bag, before, `不应修改入参：${label}`);
        if (res.pick === null) {
          assert.deepEqual(res.bag, [], `pick 为 null 时剩余袋应为空：${label}`);
        } else {
          assert.ok(available.includes(res.pick), `pick 必须在 availableIds 里：${label}`);
          assert.notEqual(res.pick, avoidId, `pick 不能是 avoidId：${label}`);
          const idx = bag.indexOf(res.pick);
          for (const skipped of bag.slice(0, idx)) {
            assert.ok(skipped === avoidId || !available.includes(skipped), `pick 之前不应还有可播项 ${skipped}：${label}`);
          }
          // 剩余袋就是原 bag 从 pick 之后开始的切片：只删了被跳过项与 pick，之后尚未扫描的项原样保留
          assert.deepEqual(res.bag, bag.slice(idx + 1), `剩余袋应是 pick 之后的切片：${label}`);
        }
      }
    }
  }
  assert.equal(checked, 7 * 7 * 5);
});

test("整轮模拟：建袋后逐个取出，除当前曲外每首恰好播一次，袋空后没有下一首", () => {
  const queueIds = ["t1", "t2", "t3", "t4", "t2", "t5", "t1"];
  const unique = ["t1", "t2", "t3", "t4", "t5"];
  const available = new Set(queueIds);
  let current = "t1";
  // 去重去当前后 [t2, t3, t4, t5]；rng 恒 0.5：i=3: j=2 → t2 t3 t5 t4；i=2: j=1 → t2 t5 t3 t4；i=1: j=1 → 不变
  let bag = createShuffleBag(queueIds, current, constantRng(0.5));
  assert.deepEqual(bag, ["t2", "t5", "t3", "t4"]);
  const played: string[] = [];
  for (let guard = 0; guard < 10 && bagHasNext(bag, available, current); guard += 1) {
    const res = takeFromBag(bag, available, current);
    assert.notEqual(res.pick, null);
    assert.notEqual(res.pick, current);
    current = res.pick as string;
    played.push(current);
    bag = res.bag;
  }
  assert.deepEqual(played, ["t2", "t5", "t3", "t4"]);
  assert.deepEqual([...played].sort(), unique.filter((id) => id !== "t1").sort());
  assert.equal(new Set(played).size, played.length);
  assert.equal(bagHasNext(bag, available, current), false);
  assert.deepEqual(takeFromBag(bag, available, current), { pick: null, bag: [] });
});
