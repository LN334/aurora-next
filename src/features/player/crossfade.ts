/**
 * 双 deck 交叉淡化的纯计算。
 *
 * 何时开始、过渡还剩多久、两路各给多少增益都收在这里；
 * 不碰播放器、不碰 DOM，engine.ts 只负责按结果推音量。
 */

/** 设置页可选的交叉淡化秒数：关、3 秒、6 秒、10 秒。 */
export const CROSSFADE_SECONDS = [0, 3, 6, 10] as const;

/** 未设置或读到脏值时使用的默认档位。 */
export const DEFAULT_CROSSFADE_SEC = 6;

/** 把任意来源的值收敛到合法档位：数值且在档位表里才原样保留，否则回默认。 */
export function normalizeCrossfadeSec(value: unknown): number {
  return typeof value === "number" && (CROSSFADE_SECONDS as readonly number[]).includes(value)
    ? value
    : DEFAULT_CROSSFADE_SEC;
}

/** 判断这一拍要不要启动交叉淡化所需的播放状态。 */
export interface CrossfadeReadiness {
  duration: number;
  position: number;
  crossfadeSec: number;
  hasNext: boolean;
  isTrial: boolean;
  playing: boolean;
  busy: boolean;
}

/**
 * 是否该开始淡入下一首：只在正常播放、非试听、空闲、有下一首且档位开启时，
 * 剩余时长不大于档位才触发。刚好等于档位也算，不能等到滑过头。
 */
export function shouldStartCrossfade(input: CrossfadeReadiness): boolean {
  return (
    input.playing &&
    !input.isTrial &&
    !input.busy &&
    input.hasNext &&
    input.crossfadeSec > 0 &&
    Number.isFinite(input.duration) &&
    input.duration > 0 &&
    Number.isFinite(input.position) &&
    input.position >= 0 &&
    input.position < input.duration &&
    input.duration - input.position <= input.crossfadeSec
  );
}

/**
 * 这一轮淡化实际持续多久：取剩余时长与档位的较小值，下限为 0。
 * 剩余或档位不是有限数时按 0 处理；不足 0.05 秒视为没有过渡，直接归零。
 */
export function crossfadeSpan(input: { remainingSec: number; crossfadeSec: number }): number {
  const remaining = Number.isFinite(input.remainingSec) ? input.remainingSec : 0;
  const sec = Number.isFinite(input.crossfadeSec) ? input.crossfadeSec : 0;
  const span = Math.min(Math.max(0, remaining), sec);
  return span < 0.05 ? 0 : span;
}

/**
 * 等功率增益：t=0 旧 deck 满、新 deck 静音；t=1 反过来；t=0.5 两边各约 0.7071，
 * 让交叉处总功率保持稳定。t 先夹到 [0,1]，NaN 按 0 处理。
 */
export function crossfadeGains(t: number): { out: number; in: number } {
  const clamped = Number.isNaN(t) ? 0 : Math.min(1, Math.max(0, t));
  const angle = (clamped * Math.PI) / 2;
  return { out: Math.cos(angle), in: Math.sin(angle) };
}
