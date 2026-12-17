/**
 * 睡眠定时的纯计算：状态构造、到点判定、剩余时间与显示格式。
 *
 * 不碰播放器、计时器与 DOM，Node 单测直接覆盖；sleepTimer.ts 只负责
 * 把这里的结果挂到 zustand 与 setTimeout / setInterval 上。
 */

export type SleepMode = "off" | "duration" | "endOfTrack";

export interface SleepState {
  mode: SleepMode;
  /** duration 模式的截止墙钟毫秒；其余模式为 null。 */
  endsAt: number | null;
  /** endOfTrack 模式记下的当前曲 id；其余模式为 null。 */
  trackId: string | null;
}

/** 设置菜单里的三档时长（分钟）。 */
export const SLEEP_MINUTES = [15, 30, 60] as const;

/** 关闭：没有截止时间，也没有盯着的曲目。每次返回新对象，调用方改不脏默认值。 */
export function offState(): SleepState {
  return { mode: "off", endsAt: null, trackId: null };
}

/** 按时长定时：从 now 起算，到点时间 = now + minutes * 60000。 */
export function durationState(minutes: number, now: number): SleepState {
  return { mode: "duration", endsAt: now + minutes * 60000, trackId: null };
}

/** 播完当前曲：记下此刻的曲目 id，到点与否交给切歌监听判断。 */
export function endOfTrackState(trackId: string): SleepState {
  return { mode: "endOfTrack", endsAt: null, trackId };
}

/**
 * 到点判定：只有 duration 且 now 已经走到（或越过）endsAt 才算过期，
 * 刚好等于 endsAt 也算；过期后回到 off。其余状态与未到点时原样返回。
 */
export function checkExpiry(state: SleepState, now: number): { expired: boolean; state: SleepState } {
  if (state.mode !== "duration" || state.endsAt === null) return { expired: false, state };
  if (now >= state.endsAt) return { expired: true, state: offState() };
  return { expired: false, state };
}

/**
 * 剩余毫秒：duration 给 max(0, endsAt - now)，到点或过了贴地到 0；
 * off / endOfTrack 没有倒计时，返回 null。
 */
export function remainingMs(state: SleepState, now: number): number | null {
  if (state.mode !== "duration" || state.endsAt === null) return null;
  return Math.max(0, state.endsAt - now);
}

/**
 * 把剩余毫秒排成计时文案：不足 1 小时是 "14:32"，满 1 小时是 "1:02:05"。
 * 先把总时长按秒向上取整再拆时分秒，所以 59999ms 进位成 "1:00" 而不是 "0:60"；
 * 0（以及非正数、非有限数）给 "0:00"。
 */
export function formatRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0:00";
  const totalSec = Math.ceil(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const ss = String(s).padStart(2, "0");
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${ss}`;
  return `${m}:${ss}`;
}
