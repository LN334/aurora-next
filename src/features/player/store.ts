import { create } from "zustand";
import { SOURCE_LABEL, type Track } from "../library/model";
import { loadLikes, loadLast, loadRecent, pushRecent, saveLikes } from "./persist";
import { syncLike } from "../library/likeSync";
import { usePlatformLikes } from "../library/likes";
import { loadTrack, nextRate } from "./engine";
import { fetchRoam } from "./roam";
import { useSettings } from "../settings/store";
import { bagHasNext, createShuffleBag, takeFromBag } from "./shuffle";

/** 一条提示：一句话，可带一个动作。文案走书面语，不写口语与解释性长句。 */
export type NoticeTone = "info" | "warn" | "error";
export interface NoticeAction {
  label: string;
  onClick(): void;
}
export interface NoticeInfo {
  text: string;
  tone?: NoticeTone;
  action?: NoticeAction;
  /** 毫秒；默认 4500。 */
  ttl?: number;
  /**
   * 试听片段放完的说明要跟着下一首继续显示：
   * 普通提示在新歌加载成功时会被撤掉，这个不会。
   */
  kind?: "trial";
}

/** 一首都没有时的占位。id 为空，播放条据此画空态，不拿演示曲目充数。 */
const EMPTY_TRACK: Track = {
  id: "",
  title: "",
  artist: "",
  album: "",
  duration: 0,
  source: "local",
};

/** 上次退出时在放的那一首。启动直接接着放，不必再从第一首开始。 */
const last = loadLast();
/**
 * 冷启动时手上那首（上次退出前在放的）也该算「听过」，
 * 否则一打开就是「还没播过歌」，但播放条明明有歌。
 */
const recent0 = last ? pushRecent(last.track) : loadRecent();
const likes0 = loadLikes();

/**
 * 冷启动的队列只用真歌：上次那首、最近播放、喜欢的。
 * 取流按 "provider:nativeId" 走，没有前缀的旧演示数据一律不进队列。
 */
const pool: Track[] = [];
for (const t of [...(last ? [last.track] : []), ...recent0, ...likes0]) {
  if (!t.id.includes(":") && (t.alts?.length ?? 0) === 0) continue;
  if (pool.some((x) => x.id === t.id)) continue;
  pool.push(t);
}
const startQueue = pool;
const startIndex = Math.max(
  0,
  last ? startQueue.findIndex((t) => t.id === last.track.id) : 0,
);

/** 循环：关（播完就停）、列表循环、单曲循环。 */
export type RepeatMode = "off" | "all" | "one";

/** 播放模式：顺序 / 列表循环 / 单曲循环 / 随机。四态共用一个入口。 */
export type PlayMode = "order" | "loop" | "one" | "shuffle";

export function modeOf(shuffle: boolean, repeat: RepeatMode): PlayMode {
  if (shuffle) return "shuffle";
  if (repeat === "one") return "one";
  if (repeat === "off") return "order";
  return "loop";
}

export function nextMode(mode: PlayMode): PlayMode {
  if (mode === "order") return "loop";
  if (mode === "loop") return "one";
  if (mode === "one") return "shuffle";
  return "order";
}

type PlayerStore = {
  queue: Track[];
  index: number;
  track: Track;
  playing: boolean;
  roaming: boolean;
  progress: number;
  /** 随机：开着时上/下一首跳到队列里随便一首，不按顺序。 */
  shuffle: boolean;
  /** 洗牌袋：随机模式下接下来要播的曲目 id（未播集合，不含当前曲）。 */
  shuffleBag: string[];
  /** 倍速。只有播放页给入口，切首歌不清零。 */
  rate: number;
  /** 当前这首歌实际拿到的音质档（上游原值），换曲前不知道就是 null。 */
  quality: string | null;
  /** 这一档是从哪家取到的；播放条据此只列那家支持的档位。 */
  qualityProvider: string | null;
  /** 上游只给了试听片段（没买/没登录）。换曲时一律先清掉。 */
  trial: boolean;
  repeat: RepeatMode;
  muted: boolean;
  /** 我喜欢的。本地先存着，登录后再同步到上游。 */
  likes: Track[];
  /** 真的听过才有的播放历史。 */
  recent: Track[];
  /** 这一轮漫游里点过不喜欢的，不再放。 */
  banned: string[];
  /** 连续几首取不到可播的音源。到了上限就停，别一首接一首偷偷跳过。 */
  badStreak: number;
  /** 自然播完的次数：onEnded 与引擎单曲循环原地重播时各加一，睡眠定时靠它识别「这一首放完了」。 */
  endedSeq: number;
  /**
   * 正在取流（问地址 + 探针）。
   *
   * 点一首歌到出声之间可能隔几秒：没有这个标志，界面看上去就是「点了没反应」。
   */
  loading: boolean;
  /**
   * 正在缓冲：声音断了、界面却还写着「正在播放」，用户会以为播放器坏了。
   * 只在真的断流一小会儿之后才置真；起播阶段的取流由 loading 负责。
   */
  buffering: boolean;
  /** 一次性提示（取流失败、需要登录之类），几秒后自动清掉。 */
  notice: NoticeInfo | null;
  /** 界面发起的跳转（比例 0~1），useAudioSync 消费后清零。 */
  seekTo: number | null;
  play: () => void;
  pause: () => void;
  toggle: () => void;
  next: () => void;
  prev: () => void;
  setRoam: (on: boolean) => void;
  playTrack: (track: Track, list?: Track[]) => void;
  playQueue: (list: Track[], index: number) => void;
  /** 清空队列。正在放的那首一起停掉，播放条回到空态。 */
  clearQueue: () => void;
  /** 队列编辑：把曲目插到当前曲之后当「下一首」播，不打断当前曲；空队列直接起播。 */
  playNext: (track: Track) => void;
  /** 队列编辑：移除第 index 项；删的是正在播的那首就接着播下一首，删空则回空态。 */
  removeFromQueue: (index: number) => void;
  /** 队列编辑：把第 index 项上移/下移一位（delta 取 ±1，越界忽略）。 */
  moveInQueue: (index: number, delta: number) => void;
  setProgress: (p: number) => void;
  setNotice: (notice: NoticeInfo | null) => void;
  seek: (ratio: number) => void;
  clearSeek: () => void;
  toggleShuffle: () => void;
  cycleRate: () => void;
  setQuality: (level: string | null, provider?: string) => void;
  setTrial: (trial: boolean) => void;
  /**
   * 当前这首放不出来（error 事件或播放器没起来）。
   * 连跳一首算运气差，连续两首就停下来说清楚，别像旧版那样闷头跳六首。
   */
  markBadTrack: (reason: string) => void;
  /** 取到可播音源后清零，免得历史失败把后面的歌也拖进「连续失败」。 */
  clearBadStreak: () => void;
  setLoading: (loading: boolean) => void;
  setBuffering: (buffering: boolean) => void;
  cycleRepeat: () => void;
  /** 四态播放模式的一颗键：顺序 → 列表循环 → 单曲循环 → 随机。 */
  cycleMode: () => void;
  /** 系统媒体控件下发的是显式值，不是「切换」，所以单独给三个设置动作。 */
  setShuffle: (on: boolean) => void;
  setRepeat: (mode: RepeatMode) => void;
  setRate: (rate: number) => void;
  /**
   * 一首自然播完时的处理：单曲循环、列表到头停下、否则往下走。
   * 交叉淡入已经把下一首放上来了：传它所在的格子，按这个格子换曲。
   */
  onEnded: (nextIndex?: number) => void;
  /** 记一次自然播完（不动队列/进度），给睡眠定时的「播完当前曲」用。 */
  markEnded: () => void;
  toggleMute: () => void;
  like: (track: Track) => void;
  skip: () => void;
};

/** 随机挑一个不是当前的格子。 */
function randomOther(length: number, current: number): number {
  if (length <= 1) return current;
  let n = current;
  while (n === current) n = Math.floor(Math.random() * length);
  return n;
}

/**
 * 洗牌模式真正切歌时吃袋：先取袋里第一个还留在队列、又不是当前曲的 id；
 * 袋空了才重新洗一袋（整个队列除当前曲外各来一次，所以一轮内不重复）。
 *
 * 抽完顺手看一眼袋里还剩不剩下一首：空了就趁现在预洗下一袋（排除刚抽中的这首）。
 * 这样引擎提前「看」下一首（交叉淡化要提前取流）时，袋头永远有确定的一首，
 * 不会每 200ms 重新掷一次骰子；而预看本身只读不消费，真正的消费在切歌那一刻。
 */
function drawShuffledNext(s: {
  queue: Track[];
  index: number;
  shuffleBag: string[];
}): { index: number; shuffleBag: string[] } | null {
  const n = s.queue.length;
  if (n === 0) return null;
  const ids = s.queue.map((t) => t.id);
  const curId = s.queue[s.index]?.id ?? null;
  const drawn = takeFromBag(s.shuffleBag, ids, curId);
  let bag = drawn.bag;
  let pick = drawn.pick;
  if (pick === null) {
    const fresh = createShuffleBag(ids, curId);
    pick = fresh[0] ?? null;
    bag = fresh.slice(1);
    if (pick === null) return null;
  }
  const idx = s.queue.findIndex((t) => t.id === pick);
  if (idx < 0) return null;
  if (!bagHasNext(bag, ids, pick) && n > 1) bag = createShuffleBag(ids, pick);
  return { index: idx, shuffleBag: bag };
}

/**
 * 自然播完该换到哪一格；null 表示「不换曲」——单曲循环，或列表到头停下。
 *
 * 抽出来给引擎提前决定「下一首是谁」：交叉淡入要在旧歌还没放完时先把它叠进来，
 * 到让位时再让 onEnded 按同一格接上。随机模式只读袋头（不消费），
 * 真正消费在 next()/onEnded() 里，所以预看与切歌必然是同一首。
 */
export function nextIndexOnEnded(s: {
  queue: Track[];
  index: number;
  shuffle: boolean;
  repeat: RepeatMode;
  shuffleBag?: string[];
  track?: Track;
}): number | null {
  if (s.queue.length === 0) return null;
  if (s.shuffle) {
    const curId = s.queue[s.index]?.id ?? s.track?.id ?? null;
    const { pick } = takeFromBag(s.shuffleBag ?? [], s.queue.map((t) => t.id), curId);
    if (pick !== null) {
      const idx = s.queue.findIndex((t) => t.id === pick);
      if (idx >= 0) return idx;
    }
    if (s.queue.length <= 1) return s.index;
    /* 袋空不该发生（drawShuffledNext 抽完就预洗下一袋）；真碰上就确定性地取下一格，免得多看几次给出不同的歌。 */
    return (s.index + 1) % s.queue.length;
  }
  if (s.repeat === "one") return null;
  if (s.repeat === "off" && s.index >= s.queue.length - 1) return null;
  return (s.index + 1) % s.queue.length;
}

export const usePlayer = create<PlayerStore>((set, get) => ({
  queue: startQueue,
  index: startIndex,
  track: startQueue[startIndex] ?? EMPTY_TRACK,
  playing: false,
  roaming: false,
  progress: last?.progress ?? 0,
  shuffle: false,
  shuffleBag: [],
  rate: 1,
  quality: null,
  qualityProvider: null,
  trial: false,
  repeat: "all",
  muted: false,
  likes: likes0,
  recent: recent0,
  banned: [],
  badStreak: 0,
  endedSeq: 0,
  loading: false,
  buffering: false,
  seekTo: null,
  notice: null,

  play: () => set({ playing: true }),
  pause: () => set({ playing: false }),
  toggle: () => set((s) => ({ playing: !s.playing })),

  next: () => {
    set((s) => {
      if (s.queue.length === 0) return {};
      if (s.shuffle) {
        const d = drawShuffledNext(s);
        if (!d) return {};
        const track = s.queue[d.index]!;
        return { index: d.index, track, progress: 0, seekTo: 0, trial: false, recent: pushRecent(track), shuffleBag: d.shuffleBag };
      }
      const idx = (s.index + 1) % s.queue.length;
      const track = s.queue[idx]!;
      return { index: idx, track, progress: 0, seekTo: 0, trial: false, recent: pushRecent(track) };
    });
    maybeExtendRoam();
  },

  prev: () =>
    set((s) => {
      if (s.queue.length === 0) return {};
      const idx = s.shuffle
        ? randomOther(s.queue.length, s.index)
        : (s.index - 1 + s.queue.length) % s.queue.length;
      const track = s.queue[idx];
      return { index: idx, track, progress: 0, seekTo: 0, trial: false, recent: pushRecent(track) };
    }),

  setProgress: (p) => set({ progress: p }),
  setNotice: (notice) => set({ notice }),
  seek: (ratio) => set({ seekTo: Math.min(1, Math.max(0, ratio)), progress: Math.min(1, Math.max(0, ratio)) }),
  clearSeek: () => set({ seekTo: null }),
  toggleShuffle: () =>
    set((s) => {
      const on = !s.shuffle;
      /* 开随机就洗一袋（不含当前曲）：这一轮把队列里其余的歌各放一次再重洗。 */
      return on
        ? { shuffle: true, shuffleBag: createShuffleBag(s.queue.map((t) => t.id), s.track.id) }
        : { shuffle: false, shuffleBag: [] };
    }),

  cycleRate: () => set((s) => ({ rate: nextRate(s.rate) })),

  setQuality: (level, provider) =>
    set(provider ? { quality: level, qualityProvider: provider } : { quality: level }),

  setTrial: (trial) => set({ trial }),
  setLoading: (loading) => set({ loading }),
  setBuffering: (buffering) => set({ buffering }),

  markBadTrack: (reason) => {
    const s = get();
    /* 设置里的「加载失败时自动跳过下一首」：开着一首接一首跳，直到成功或跳满一整轮。 */
    const auto = useSettings.getState().value.autoSkipUnplayable;
    const streak = s.badStreak + 1;
    const limit = auto ? Math.max(1, s.queue.length) : 2;
    if (streak >= limit || s.queue.length <= 1) {
      /* 停下来的时候必须留一条出路：网络抖一下不该逼用户重新点一遍。 */
      set({
        badStreak: 0,
        playing: false,
        notice: { text: reason, tone: "warn", action: { label: "重试", onClick: () => void loadTrack(get().track) } },
      });
      return;
    }
    set({
      badStreak: streak,
      notice: { text: auto ? "这首歌放不出来，正在自动跳过" : "这首歌放不出来，已跳到下一首", tone: "warn" },
    });
    get().next();
  },

  clearBadStreak: () => set({ badStreak: 0 }),
  markEnded: () => set((s) => ({ endedSeq: s.endedSeq + 1 })),

  cycleRepeat: () =>
    set((s) => ({ repeat: s.repeat === "all" ? "one" : s.repeat === "one" ? "off" : "all" })),

  setShuffle: (on) =>
    set((s) => ({
      shuffle: on,
      shuffleBag: on ? createShuffleBag(s.queue.map((t) => t.id), s.track.id) : [],
    })),
  setRepeat: (mode) => set({ repeat: mode }),
  setRate: (rate) => set({ rate: Number.isFinite(rate) && rate > 0 ? rate : 1 }),

  /** 顺序 → 列表循环 → 单曲循环 → 随机 → 顺序。 */
  cycleMode: () =>
    set((s) => {
      const next = nextMode(modeOf(s.shuffle, s.repeat));
      return {
        shuffle: next === "shuffle",
        repeat: next === "loop" ? "all" : next === "one" ? "one" : "off",
        shuffleBag: next === "shuffle" ? createShuffleBag(s.queue.map((t) => t.id), s.track.id) : [],
      };
    }),

  onEnded: (nextIndex) => {
    get().markEnded();
    set((s) => {
      if (s.queue.length === 0) return { playing: false };
      /*
       * 交叉淡入已经让新歌在放了：按时长扣掉的开头那几秒不能重来，
       * 所以这里不清 seekTo（设成 0 会让界面把新歌拖回开头），进度由引擎再校准。
       */
      if (typeof nextIndex === "number" && nextIndex >= 0 && nextIndex < s.queue.length) {
        const chosen = s.queue[nextIndex]!;
        let shuffleBag = s.shuffleBag;
        if (s.shuffle) {
          /* 引擎把下一首顶上来了：它通常就是袋头，从袋里划掉；对不上就按 id 剔掉，再保底预洗下一袋。 */
          const ids = s.queue.map((t) => t.id);
          shuffleBag = s.shuffleBag.filter((id) => id !== chosen.id && ids.includes(id));
          if (!bagHasNext(shuffleBag, ids, chosen.id) && s.queue.length > 1) shuffleBag = createShuffleBag(ids, chosen.id);
        }
        return { index: nextIndex, track: chosen, progress: 0, seekTo: null, trial: false, recent: pushRecent(chosen), shuffleBag };
      }
      /* 不循环、不随机、已经是最后一首：放完就停，别偷偷从头再来。 */
      /* 单曲循环：回到开头重放这一首。 */
      if (s.repeat === "one" && !s.shuffle) {
        return { progress: 0, seekTo: 0, trial: false };
      }
      if (s.shuffle) {
        const d = drawShuffledNext(s);
        if (!d) {
          /* 队列里只有这一首：跟着重放它。 */
          return { progress: 0, seekTo: 0, trial: false };
        }
        const track = s.queue[d.index]!;
        return { index: d.index, track, progress: 0, seekTo: 0, trial: false, recent: pushRecent(track), shuffleBag: d.shuffleBag };
      }
      const idx = nextIndexOnEnded(s);
      if (idx === null) return { playing: false, progress: 1, trial: false };
      const track = s.queue[idx]!;
      return { index: idx, track, progress: 0, seekTo: 0, trial: false, recent: pushRecent(track) };
    });
    maybeExtendRoam();
  },
  toggleMute: () => set((s) => ({ muted: !s.muted })),

  playTrack: (track, list) =>
    set((s) => {
      const q = list && list.length > 0 ? list : s.queue.some((t) => t.id === track.id) ? s.queue : [track];
      const idx = Math.max(0, q.findIndex((t) => t.id === track.id));
      return {
        queue: q,
        index: idx,
        track,
        playing: true,
        progress: 0,
        seekTo: 0,
        trial: false,
        roaming: false,
        recent: pushRecent(track),
        /* 换了一张队列：旧袋里的 id 对新队列没意义，重新洗一袋（排除点中的这首）。 */
        shuffleBag: s.shuffle ? createShuffleBag(q.map((t) => t.id), track.id) : s.shuffleBag,
      };
    }),

  playQueue: (list, index) =>
    set((s) => {
      if (list.length === 0) return {};
      const idx = Math.min(Math.max(0, index), list.length - 1);
      const track = list[idx];
      /*
       * 漫游中点队列里的另一首，是「换一首」不是「退出漫游」——
       * 队列就是漫游流本身，退出去等于把用户刚挑的那首又扔回普通播放。
       * 从别处（最近播放、搜索、歌单）点进来的歌仍算离开漫游。
       */
      const keepRoam = s.roaming && list === s.queue;
      return {
        queue: list,
        index: idx,
        track,
        playing: true,
        progress: 0,
        seekTo: 0,
        trial: false,
        roaming: keepRoam,
        recent: pushRecent(track),
        shuffleBag: s.shuffle ? createShuffleBag(list.map((t) => t.id), track.id) : s.shuffleBag,
      };
    }),

  clearQueue: () =>
    set(() => ({
      queue: [],
      index: 0,
      track: EMPTY_TRACK,
      playing: false,
      progress: 0,
      seekTo: 0,
      roaming: false,
      shuffleBag: [],
      badStreak: 0,
    })),

  playNext: (track) =>
    set((s) => {
      /* 队列还是空的：没有「当前曲」可插在谁后面，直接起播。 */
      if (s.queue.length === 0 || !s.track.id) {
        return {
          queue: [track],
          index: 0,
          track,
          playing: true,
          progress: 0,
          seekTo: 0,
          trial: false,
          recent: pushRecent(track),
          shuffleBag: [],
        };
      }
      const at = Math.min(s.queue.length, s.index + 1);
      const queue = [...s.queue.slice(0, at), track, ...s.queue.slice(at)];
      let shuffleBag = s.shuffleBag;
      if (s.shuffle) {
        /* 随机模式的「下一首」由袋子说话：把它顶到袋头，并去掉袋里原来的同一首。 */
        const ids = new Set(queue.map((t) => t.id));
        const rest = s.shuffleBag.filter((id) => id !== track.id && ids.has(id));
        shuffleBag = [track.id, ...rest];
      }
      return { queue, shuffleBag };
    }),

  removeFromQueue: (index) =>
    set((s) => {
      if (!Number.isInteger(index) || index < 0 || index >= s.queue.length) return {};
      const queue = s.queue.filter((_, i) => i !== index);
      if (queue.length === 0) {
        return {
          queue: [],
          shuffleBag: [],
          index: 0,
          track: EMPTY_TRACK,
          playing: false,
          progress: 0,
          seekTo: 0,
          trial: false,
          roaming: false,
          badStreak: 0,
        };
      }
      const ids = queue.map((t) => t.id);
      let shuffleBag = s.shuffle ? s.shuffleBag.filter((id) => ids.includes(id)) : s.shuffleBag;
      /* 删的是前面的行：当前曲所在的格子跟着前移一格。 */
      if (index < s.index) return { queue, index: s.index - 1, shuffleBag };
      /* 删的是后面的行：当前曲与格子都不动。 */
      if (index > s.index) return { queue, shuffleBag };
      /* 删的是正在播的那首：接着播下一首（删的是末尾一行就退到新的最后一行）。 */
      const slot = Math.min(index, queue.length - 1);
      if (s.shuffle) {
        const d = drawShuffledNext({ queue, index: slot, shuffleBag });
        if (d) {
          const track = queue[d.index]!;
          return {
            queue,
            index: d.index,
            track,
            progress: 0,
            seekTo: 0,
            trial: false,
            recent: pushRecent(track),
            shuffleBag: d.shuffleBag,
          };
        }
      }
      const track = queue[slot]!;
      if (s.shuffle && queue.length > 1) shuffleBag = createShuffleBag(ids, track.id);
      return { queue, index: slot, track, progress: 0, seekTo: 0, trial: false, recent: pushRecent(track), shuffleBag };
    }),

  moveInQueue: (index, delta) =>
    set((s) => {
      if (!Number.isInteger(index) || !Number.isInteger(delta)) return {};
      if (index < 0 || index >= s.queue.length) return {};
      const target = index + delta;
      if (target < 0 || target >= s.queue.length || target === index) return {};
      const queue = s.queue.slice();
      const moved = queue[index]!;
      queue[index] = queue[target]!;
      queue[target] = moved;
      /*
       * 队列格子变了，当前曲还在原地出声：只把它所在的 index 跟着挪。
       * 洗牌袋按曲目 id 记，不受格子顺序影响，不用重建。
       */
      let cur = s.index;
      if (s.index === index) cur = target;
      else if (s.index === target) cur = index;
      return { queue, index: cur };
    }),

  setRoam: (on) => {
    if (!on) {
      roamSeq += 1;
      set({ roaming: false });
      return;
    }
    /*
     * 漫游是播放态，不是换成一张新歌单：
     * 正在放的那首必须留在原位继续走，队列再换成漫游流。
     * 手上没有真歌时先不响，等推荐回来再播第一首。
     */
    const mine = ++roamSeq;
    set({ roaming: true, banned: [], playing: true });
    void fetchRoam(30).then((feed) => {
      if (roamSeq !== mine) return;
      if (feed.tracks.length === 0) {
        set({ notice: { text: "漫游暂时无法取歌", tone: "error" } });
        return;
      }
      const notice = feed.personalized ? null : { text: "漫游当前按热度推荐；登录后按个人偏好推荐" };
      usePlayer.setState((s) => {
        const curId = s.track.id;
        /* 当前这首也在推荐里：留它在原位，只把队列换掉 */
        const hit = curId ? feed.tracks.findIndex((t) => t.id === curId) : -1;
        if (hit >= 0) {
          return {
            queue: feed.tracks,
            index: hit,
            notice,
            shuffleBag: s.shuffle ? createShuffleBag(feed.tracks.map((t) => t.id), s.track.id) : s.shuffleBag,
          };
        }
        if (curId && curId.includes(":")) {
          /* 不在推荐里：插到队首继续放，别把正在听的歌切掉 */
          const queue = [s.track, ...feed.tracks.filter((t) => t.id !== curId)];
          return {
            queue,
            index: 0,
            notice,
            shuffleBag: s.shuffle ? createShuffleBag(queue.map((t) => t.id), s.track.id) : s.shuffleBag,
          };
        }
        const first = feed.tracks[0]!;
        return {
          queue: feed.tracks,
          index: 0,
          track: first,
          playing: true,
          progress: 0,
          seekTo: 0,
          recent: pushRecent(first),
          notice,
          shuffleBag: s.shuffle ? createShuffleBag(feed.tracks.map((t) => t.id), first.id) : s.shuffleBag,
        };
      });
    });
  },

  like: (track) => {
    const s = get();
    const before = s.likes;
    const had = before.some((t) => t.id === track.id);
    const likes = had ? before.filter((t) => t.id !== track.id) : [track, ...before];
    saveLikes(likes);
    set({ likes });
    void syncLike(track, !had).then((result) => {
      if (result.ok) {
        /* 喜欢页读的是平台账，写完立刻回读一次，免得红心亮了列表没变 */
        void usePlatformLikes.getState().refresh();
        const name = SOURCE_LABEL[result.provider] ?? result.provider;
        set({ notice: { text: had ? "已从" + name + "取消收藏" : "已收藏到" + name } });
      } else if (!("skipped" in result)) {
        /* 平台那边没收到就回滚，别留一个只在本地亮着的红心 */
        saveLikes(before);
        set({ likes: before, notice: { text: result.message, tone: "warn" } });
      }
    });
  },

  /** 不喜欢：跳过，并且这一轮不再出现。 */
  skip: () =>
    set((s) => {
      const banned = s.banned.includes(s.track.id) ? s.banned : [...s.banned, s.track.id];
      const rest = s.queue.filter((t) => !banned.includes(t.id));
      if (rest.length === 0) return { banned };
      const idx = randomOther(rest.length, -1);
      const picked = rest[idx]!;
      return {
        banned,
        queue: rest,
        index: idx,
        track: picked,
        progress: 0,
        seekTo: 0,
        trial: false,
        shuffleBag: s.shuffle ? createShuffleBag(rest.map((t) => t.id), picked.id) : s.shuffleBag,
      };
    }),
}));

/** 每次开始/退出漫游都 +1，用来丢弃过期的网络结果。 */
let roamSeq = 0;
let roamFetching = false;

/**
 * 漫游是个流，不是歌单：快放到队尾时提前再要一批，
 * 否则播完 30 首就停了，用户会以为「漫游断了」。
 */
function maybeExtendRoam(): void {
  const s = usePlayer.getState();
  if (!s.roaming || roamFetching) return;
  if (s.queue.length - s.index > 4) return;
  roamFetching = true;
  void fetchRoam(20)
    .then((feed) => {
      const more = feed.tracks;
      if (more.length === 0) return;
      usePlayer.setState((cur) => {
        if (!cur.roaming) return {};
        const seen = new Set(cur.queue.map((t) => t.id));
        const add = more.filter((t) => !seen.has(t.id));
        if (add.length === 0) return {};
        return { queue: [...cur.queue, ...add] };
      });
    })
    .finally(() => {
      roamFetching = false;
    });
}

/* 调试口子：--eval 探针要读真实的队列与曲目状态。 */
if (typeof window !== "undefined") {
  (window as unknown as { __player?: typeof usePlayer }).__player = usePlayer;
}
