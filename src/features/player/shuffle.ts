/**
 * 洗牌袋（shuffle bag）：纯函数、无副作用、无外部依赖，可直接在 Node 下单测。
 *
 * 袋里只保存「接下来还要播的曲目 id」（未播集合），键是 track.id；
 * 队列里重复 id 按一首算。取歌只读袋、不改入参：调用方拿到新袋自行保存。
 */

export type ShuffleBag = string[];

/** 把注入 rng 的输出收敛到 [0, 1]；非有限值视作 0，避免 rng 越界时算出非法下标丢元素。 */
function toUnit(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/** 把 ids 去重后按 Fisher–Yates 打乱成新数组（不改入参）；rng 可选注入，默认 Math.random。 */
export function shuffleIds(ids: string[], rng?: () => number): string[] {
  const random = rng ?? Math.random;
  // Set 去重并保留首次出现的顺序；Array.from 得到新数组，之后的交换不碰入参。
  const result = Array.from(new Set(ids));
  // 标准 Fisher–Yates（从后往前）：对每个 i 取 [0, i] 的随机下标 j 交换。
  for (let i = result.length - 1; i > 0; i -= 1) {
    const unit = toUnit(random());
    // rng 约定返回 [0, 1)；夹取后 j 落在 [0, i]，越界值也不会丢元素或混入 undefined。
    const j = Math.min(i, Math.floor(unit * (i + 1)));
    const tmp = result[i];
    result[i] = result[j];
    result[j] = tmp;
  }
  return result;
}

/** 为当前曲建一袋：queueIds 去重、去掉 currentId（null 则不去），洗牌返回。 */
export function createShuffleBag(
  queueIds: string[],
  currentId: string | null,
  rng?: () => number,
): string[] {
  const remaining = new Set<string>();
  for (const id of queueIds) {
    // 当前曲的重复项全部剔除；currentId 为 null 时不去任何项。
    if (currentId !== null && id === currentId) continue;
    remaining.add(id);
  }
  return shuffleIds(Array.from(remaining), rng);
}

/**
 * 从袋里取下一首：按袋顺序找第一个满足「在 availableIds 里且 id !== avoidId」的 id。
 * 返回 { pick: string | null, bag: string[] }：bag 是删掉被跳过项与 pick 之后的新袋（不修改入参）。
 * 被跳过的项只包含 pick 之前已扫描到的那些；pick 之后尚未检查的项原样保留，留待下次再判。
 * pick 为 null 表示袋中无可播项，此时全部项都已被跳过，bag 为去掉全部无效项后的空数组。
 */
export function takeFromBag(
  bag: string[],
  availableIds: Iterable<string>,
  avoidId: string | null,
): { pick: string | null; bag: string[] } {
  // availableIds 可能是数组、Set 或生成器：先物化成 Set，查询 O(1)，且生成器只消费一次。
  const available = new Set(availableIds);
  for (let i = 0; i < bag.length; i += 1) {
    const id = bag[i];
    if (id === avoidId) continue; // 本轮要避开的曲目：跳过
    if (!available.has(id)) continue; // 当前不可播或未知 id：跳过
    // 袋头到 pick 之间的项（含被跳过项与 pick）全部移除；之后尚未扫描的项保持原顺序。
    return { pick: id, bag: bag.slice(i + 1) };
  }
  // 全部项都被跳过：清除全部无效项，返回全新的空袋。
  return { pick: null, bag: [] };
}

/** 只查询不消费：袋里有没有当前可播的下一首。与 takeFromBag 的 pick !== null 完全等价。 */
export function bagHasNext(
  bag: string[],
  availableIds: Iterable<string>,
  avoidId: string | null,
): boolean {
  const available = new Set(availableIds);
  for (const id of bag) {
    if (id !== avoidId && available.has(id)) return true;
  }
  return false;
}
