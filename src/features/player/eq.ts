import { useSettings } from "../settings/store";

/** 与旧版同一套频段：10 段，最低低频、最高高频。 */
export const EQ_BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;

export const EQ_MIN = -12;
export const EQ_MAX = 12;

export interface EqPreset {
  name: string;
  gains: number[];
}

/** 预设是起点，不是「正确」：音色一半取决于耳机与房间。 */
export const EQ_PRESETS: EqPreset[] = [
  { name: "平直", gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { name: "低频加强", gains: [6, 5, 3, 1, 0, 0, 0, 0, 0, 0] },
  { name: "人声", gains: [-2, -1, 0, 2, 4, 4, 3, 1, 0, 0] },
  { name: "器乐", gains: [4, 3, 1, 0, -1, -1, 0, 1, 2, 3] },
  { name: "降低齿音", gains: [0, 0, 0, 0, 0, -1, -2, -3, -2, 0] },
];

/** 页面生成代理地址：上游 url 是绝对地址，base64url 后塞进 path。 */
export function remoteUrl(target: string): string {
  const id = btoa(encodeURIComponent(target))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return "aurora-remote://media/" + id;
}

/** 每路已接入的 deck：各自独立的 source 与 gain，共用同一条 EQ 链。 */
interface DeckNodes {
  source: MediaElementAudioSourceNode;
  gain: GainNode;
}

let ctx: AudioContext | null = null;
let bands: BiquadFilterNode[] = [];
let analyser: AnalyserNode | null = null;
let sample = new Uint8Array(0);
/** 已接入的 deck，按 attach 顺序排列（Map 保序，deckLevels 探针也按此顺序采样）。 */
const decks = new Map<HTMLAudioElement, DeckNodes>();

/** 收进 [0, 1]；NaN 按 0 处理，避免把非有限值写进 AudioParam。 */
function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * 把 <audio> 接进 Web Audio，并串上 10 段均衡。
 *
 * 现在支持多路 deck：首个 attachEq 建 AudioContext、10 段 bands、analyser 与输出链
 * （bands[last] → analyser → destination）；之后每个元素各自
 * createMediaElementSource → createGain(gain=1) → bands[0]，共用同一条 EQ 链，
 * 但每路 deck 有独立的 gain 节点，供交叉淡入淡出做 AudioParam 自动化。
 * 同一元素只能被 createMediaElementSource 接管一次，重复 attachEq 直接忽略；
 * 切歌只换 src，不动图。
 */
export function attachEq(el: HTMLAudioElement): void {
  if (decks.has(el)) return;
  if (!ctx) {
    ctx = new AudioContext({ latencyHint: "playback" });
    bands = EQ_BANDS.map((freq, i) => {
      const band = ctx!.createBiquadFilter();
      band.type = i === 0 ? "lowshelf" : i === EQ_BANDS.length - 1 ? "highshelf" : "peaking";
      band.frequency.value = freq;
      band.Q.value = 0.9;
      band.gain.value = 0;
      return band;
    });
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    sample = new Uint8Array(analyser.fftSize);

    let node: AudioNode = bands[0];
    for (let i = 1; i < bands.length; i += 1) {
      node.connect(bands[i]);
      node = bands[i];
    }
    node.connect(analyser);
    analyser.connect(ctx.destination);

    /* 探针用：读 rms 判断有没有真信号（静音比报错更难查）。 */
    (window as unknown as { __eq?: unknown }).__eq = {
      level: () => {
        if (!analyser) return 0;
        analyser.getByteTimeDomainData(sample);
        let sum = 0;
        for (const value of sample) {
          const v = (value - 128) / 128;
          sum += v * v;
        }
        return Math.sqrt(sum / sample.length);
      },
      gains: () => bands.map((b) => b.gain.value),
      state: () => ({ state: ctx?.state ?? "closed", bands: bands.length }),
      /* 按 attach 顺序返回各路 deck 当前 gain，真机探针采样淡入淡出用。 */
      deckLevels: () => Array.from(decks.values(), (deck) => deck.gain.gain.value),
    };
  }

  const source = ctx.createMediaElementSource(el);
  const gain = ctx.createGain();
  gain.gain.value = 1;
  source.connect(gain);
  gain.connect(bands[0]);
  decks.set(el, { source, gain });
}

/** 设置一改就调这里：关掉时把每段都归零，而不是留一条看不见的曲线。 */
export function applyEq(): void {
  const { eqEnabled, eqGains } = useSettings.getState().value;
  bands.forEach((band, i) => {
    const gain = eqEnabled ? (eqGains[i] ?? 0) : 0;
    band.gain.value = Math.min(EQ_MAX, Math.max(EQ_MIN, gain));
  });
}

/** 淡入淡出曲线：linear 线性振幅；equalPower 等功率（sin/cos），交叉淡化中间不塌音量。 */
export type DeckCurve = "linear" | "equalPower";

/**
 * 把某路 deck 的 gain 立即设为 value（收进 [0, 1]）；未 attach 的元素直接忽略。
 * 先取消该参数已排期的自动化，再写当前值，避免旧淡入淡出把音量拉回去。
 */
export function setDeckLevel(el: HTMLAudioElement, value: number): void {
  const deck = decks.get(el);
  if (!deck || !ctx) return;
  const param = deck.gain.gain;
  param.cancelScheduledValues(ctx.currentTime);
  param.value = clamp01(value);
}

/**
 * 用 AudioParam 自动化把某路 deck 的 gain 从当前值斜坡到 to（收进 [0, 1]）。
 *
 * 全程不依赖 setInterval/setTimeout：ms 非正或非有限时退化为 setDeckLevel 立即生效；
 * linear 走 setValueAtTime + linearRampToValueAtTime；
 * equalPower 走 setValueCurveAtTime，约 10ms 一个采样点，首尾精确等于 from / target。
 * 未 attach 的元素直接忽略。
 */
export function rampDeckLevel(el: HTMLAudioElement, to: number, ms: number, curve: DeckCurve = "linear"): void {
  const deck = decks.get(el);
  if (!deck || !ctx) return;
  const target = clamp01(to);
  if (!Number.isFinite(ms) || ms <= 0) {
    setDeckLevel(el, target);
    return;
  }
  const param = deck.gain.gain;
  const now = ctx.currentTime;
  /* 先取当前值再取消：cancel 之后再读就未必是正在播放的旧值了。 */
  const from = param.value;
  param.cancelScheduledValues(now);

  if (curve === "equalPower") {
    /* steps >= 2，t 从 0 到 1；曲线总时长仍是精确的 ms/1000 秒，采样间隔 ms/steps ≤ 10ms。 */
    const steps = Math.max(2, Math.ceil(ms / 10));
    const values = new Float32Array(steps + 1);
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      values[i] = from * Math.cos((t * Math.PI) / 2) + target * Math.sin((t * Math.PI) / 2);
    }
    /* 三角函数端点有浮点残差（cos(π/2) ≈ 6.1e-17），首尾必须精确：fade out = T·cos，fade in = T·sin。 */
    values[0] = from;
    values[steps] = target;
    try {
      param.setValueCurveAtTime(values, now, ms / 1000);
    } catch (err) {
      /* 极端情况（旧曲线区间冲突等）保守兜底为立即设值；不静默，留一条 warn 便于排查。 */
      console.warn("[eq] rampDeckLevel equalPower 曲线调度失败，回退 setDeckLevel：", err);
      setDeckLevel(el, target);
    }
    return;
  }

  param.setValueAtTime(from, now);
  param.linearRampToValueAtTime(target, now + ms / 1000);
}

/**
 * 读取某路 deck 当前 gain 值（AudioParam.value）。
 * 未 attach 的元素没有 gain 节点，返回 0。
 */
export function deckLevel(el: HTMLAudioElement): number {
  const deck = decks.get(el);
  return deck ? deck.gain.gain.value : 0;
}

let freqData = new Uint8Array(0);

/** 原始频谱字节（0–255），给调音台的电平图用；音频图还没建好时是 null。 */
export function spectrumBytes(): Uint8Array | null {
  if (!analyser) return null;
  if (freqData.length !== analyser.frequencyBinCount) {
    freqData = new Uint8Array(analyser.frequencyBinCount);
  }
  analyser.getByteFrequencyData(freqData);
  return freqData;
}

/** 原始时域字节，128 是静音中位；画波形与算峰值/RMS 都用它。 */
export function waveformBytes(): Uint8Array | null {
  if (!analyser) return null;
  if (sample.length !== analyser.fftSize) sample = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(sample);
  return sample;
}

/** 输出采样率与 AudioContext 状态，电平面板底下一行读数用。 */
export function audioInfo(): { sampleRate: number; state: string } | null {
  if (!ctx) return null;
  return { sampleRate: ctx.sampleRate, state: ctx.state };
}


/**
 * 频谱柱：按对数分箱取峰值，32 根覆盖 40Hz–16kHz。
 *
 * 对数而非线性：音乐的能量绝大多数挤在低频，线性分箱会让右边二十根几乎不动。
 */
export function spectrumBars(count = 32): number[] {
  if (!analyser || !ctx) return [];
  if (freqData.length !== analyser.frequencyBinCount) {
    freqData = new Uint8Array(analyser.frequencyBinCount);
  }
  analyser.getByteFrequencyData(freqData);
  const bins = freqData.length;
  const nyquist = ctx.sampleRate / 2;
  const low = 40;
  const high = 16000;
  const bars: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const from = low * Math.pow(high / low, i / count);
    const to = low * Math.pow(high / low, (i + 1) / count);
    const start = Math.min(bins - 1, Math.max(0, Math.floor((from / nyquist) * bins)));
    const end = Math.min(bins, Math.max(start + 1, Math.ceil((to / nyquist) * bins)));
    let peak = 0;
    for (let bin = start; bin < end; bin += 1) {
      if (freqData[bin] > peak) peak = freqData[bin];
    }
    bars.push(peak / 255);
  }
  return bars;
}

/** 浏览器可能把 context 起在 suspended：第一次手势播放时恢复。 */
export function resumeEq(): void {
  if (ctx && ctx.state === "suspended") void ctx.resume();
}
