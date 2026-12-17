import { create } from "zustand";
import { usePlayer } from "./store";
import {
  durationState,
  endOfTrackState,
  offState,
  remainingMs,
  type SleepMode,
} from "./sleepCore";

/**
 * 睡眠定时器的实时状态。
 *
 * 纯状态（mode / endsAt / trackId）由 sleepCore 构造；这里多存一份当前显示的
 * remainingMs，以及 duration 模式所选档位 minutes（供菜单高亮，不参与计算）。
 * 计时器与监听都在模块级，卸载菜单不影响定时；导入方向只有 sleepTimer → store。
 */
export interface SleepTimerStore {
  mode: SleepMode;
  endsAt: number | null;
  trackId: string | null;
  remainingMs: number | null;
  /** duration 模式所选档位（分钟）；off / endOfTrack 时为 null。 */
  minutes: number | null;
  setMinutes: (minutes: number) => void;
  setEndOfTrack: () => void;
  cancel: () => void;
}

const IDLE = {
  ...offState(),
  remainingMs: null,
  minutes: null,
};

/** 模块级计时器：到点用 setTimeout，界面倒数用 setInterval。 */
let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;

function clearTimers(): void {
  if (deadlineTimer !== null) {
    clearTimeout(deadlineTimer);
    deadlineTimer = null;
  }
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

/**
 * 到点（或 endOfTrack 换曲）的统一出口：暂停播放、发一条提示、回到 off 并清计时器。
 * 先清表再动播放器，pause / setNotice 引起的状态更新不会再次进来。
 */
function expire(): void {
  if (useSleepTimer.getState().mode === "off") return;
  clearTimers();
  const p = usePlayer.getState();
  p.pause();
  p.setNotice({ text: "睡眠定时到点，已暂停播放", tone: "info" });
  useSleepTimer.setState({ ...IDLE });
}

export const useSleepTimer = create<SleepTimerStore>((set) => ({
  ...IDLE,

  setMinutes: (minutes) => {
    clearTimers();
    const now = Date.now();
    const next = durationState(minutes, now);
    const left = remainingMs(next, now) ?? 0;
    set({
      mode: next.mode,
      endsAt: next.endsAt,
      trackId: null,
      remainingMs: left,
      minutes,
    });

    /* 到点由 setTimeout 负责；再次设置或取消会先清掉它。 */
    deadlineTimer = setTimeout(() => {
      deadlineTimer = null;
      expire();
    }, left);

    /* 只有 duration 模式才有倒数可刷：每秒按真实墙钟重算，不累计漂移。 */
    tickTimer = setInterval(() => {
      const cur = useSleepTimer.getState();
      if (cur.mode !== "duration" || cur.endsAt === null) return;
      useSleepTimer.setState({ remainingMs: Math.max(0, cur.endsAt - Date.now()) });
    }, 1000);
  },

  setEndOfTrack: () => {
    clearTimers();
    const next = endOfTrackState(usePlayer.getState().track.id);
    set({
      mode: next.mode,
      endsAt: next.endsAt,
      trackId: next.trackId,
      remainingMs: null,
      minutes: null,
    });
  },

  cancel: () => {
    clearTimers();
    set({ ...IDLE });
  },
}));

let watcherBound = false;

/**
 * 安装「播完当前曲」的监听。必须在 renderer 挂载后的 effect 里调用（和 bindSmtc 一样的时机）：
 * store → engine → sleepTimer → store 是循环依赖，模块顶层直接 subscribe 时 usePlayer 还没初始化，
 * 会把整个页面卡在白屏。
 */
export function bindSleepWatcher(): void {
  if (watcherBound) return;
  watcherBound = true;
  /*
   * 两种到点信号：
   * - endedSeq 变了：这一首自然放完了一次（单曲循环原地重播、track.id 没变也算）；
   * - track.id 换成了别的歌：手动切歌也算到点，一视同仁地立即暂停。
   * 暂停、拖动进度、刷新提示都不改这两样，不会误触。
   */
  usePlayer.subscribe((state, prev) => {
    const sleep = useSleepTimer.getState();
    if (sleep.mode !== "endOfTrack") return;
    if (state.endedSeq !== prev.endedSeq) {
      expire();
      return;
    }
    if (state.track.id === prev.track.id) return;
    if (sleep.trackId === null || state.track.id === sleep.trackId) return;
    expire();
  });
}
