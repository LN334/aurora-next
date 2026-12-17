import { SOURCE_LABEL, type SourceId, type Track } from "../library/model";
import { useSettings } from "../settings/store";
import { candidatesOf } from "../library/candidates";
import { useView } from "../../app/view";
import { nextIndexOnEnded, usePlayer, type NoticeInfo } from "./store";
import { loadLast } from "./persist";
import { applyEq, attachEq, deckLevel, rampDeckLevel, remoteUrl, resumeEq, setDeckLevel } from "./eq";
import { clearWarm, resolveStream, type StreamResult } from "./stream";
import { crossfadeSpan, normalizeCrossfadeSec, shouldStartCrossfade } from "./crossfade";
import { useSleepTimer } from "./sleepTimer";

const RATES = [0.75, 1, 1.25, 1.5, 2];

let playbackRate = 1;

/**
 * 音频引擎：两条 <audio> 轮流当主。
 *
 * 旧版只有一条元素，连播只能是「淡出 → 换源 → 淡入」，中间必有一段静音。
 * 现在下一首提前叠进另一条元素，两路各自过一层等功率 gain 再汇进同一条均衡链：
 * 旧歌音量余弦下落、新歌正弦上升，总功率不变，听感上没有缝。
 *
 * active 是 display 层：画面、进度、歌词跟着它走；交叉的几秒里它仍是旧歌，
 * 旧歌放完（ended）才把 active 让给新歌并通知 store 换曲。
 */
interface Deck {
  el: HTMLAudioElement;
  /** 这个元素上装着（或正在装）哪一首。 */
  trackId: string | null;
  ready: boolean;
  graced: boolean;
  watchdog: number;
  bufferTimer: number;
  stallTimer: number;
}

type CrossPhase = "arming" | "blending";

interface PendingCross {
  seq: number;
  phase: CrossPhase;
  from: number;
  to: number;
  nextIndex: number;
  nextId: string;
  track: Track;
  /** blending 时的斜坡时长（毫秒）与起点（performance.now）。 */
  ms: number;
  startedAt: number;
  info: StreamResult | null;
}

const decks: Deck[] = [];
let active = 0;
let cross: PendingCross | null = null;
/** 每次开始或取消交叉都 +1：挂起的 await 回来发现对不上就丢弃。 */
let crossSeq = 0;
let promoteTimer = 0;
/** 刚由交叉让位过来的曲目：store 随后的 loadTrack 不该把它重装一遍。 */
let promoted: { id: string; until: number } | null = null;

let loadingFor: string | null = null;
let loadSeq = 0;

/** 断流多久才提示「缓冲中」：太短会在正常起播时闪一下。 */
const BUFFER_HINT_MS = 420;
/** 断流多久就当这条地址废了：一直转着环等不到声音，比直接换下一首更难受。 */
const STALL_GIVE_UP_MS = 20000;
/** 加载看门狗：src 就绪了但一直不出声的流，不能干等。 */
const WATCHDOG_MS = 15000;

/** 设置里的目标音量。淡入淡出期间真实电平从它追上去。 */
let targetVolume = 0.8;

function crossing(): number {
  return typeof window === "undefined" ? 0 : window.setInterval(() => maybeStartCrossfade(), 200);
}

/** 首次用到引擎时才建元素：模块一被 import 就 new Audio 会白白起一个 AudioContext。 */
function ensureDecks(): void {
  if (decks.length > 0) return;
  for (let i = 0; i < 2; i += 1) decks.push(makeDeck(i));
  for (const d of decks) setDeckLevel(d.el, targetVolume);
  applyEq();
  crossing();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopProgressLoop();
    else if (!activeEl().paused) startProgressLoop();
  });
  const w = window as unknown as Record<string, unknown>;
  /* 调试口子：--eval 探针要分别看两路的进度与 gain。 */
  w.__decks = () =>
    decks.map((d, i) => ({
      i,
      active: i === active,
      id: d.trackId,
      ready: d.ready,
      currentTime: d.el.currentTime,
      duration: d.el.duration,
      paused: d.el.paused,
      level: deckLevel(d.el),
      hasSrc: d.el.getAttribute("src") !== null,
      phase: cross && (cross.to === i || cross.from === i) ? cross.phase : null,
    }));
  w.__cross = () =>
    cross
      ? {
          seq: cross.seq,
          phase: cross.phase,
          from: cross.from,
          to: cross.to,
          nextIndex: cross.nextIndex,
          nextId: cross.nextId,
          ms: cross.ms,
          elapsedMs: cross.startedAt ? performance.now() - cross.startedAt : 0,
        }
      : null;
}

function activeEl(): HTMLAudioElement {
  ensureDecks();
  return decks[active]!.el;
}

function makeDeck(i: number): Deck {
  const a = new Audio();
  a.preload = "auto";
  /*
   * 均衡器要吃 Web Audio，而跨域源一接进图就只剩静音（不报错，最难查）。
   * 所以音频统一走本地代理（aurora-remote:），顺带把 crossOrigin 打开。
   */
  a.crossOrigin = "anonymous";
  attachEq(a);
  const d: Deck = { el: a, trackId: null, ready: false, graced: false, watchdog: 0, bufferTimer: 0, stallTimer: 0 };

  a.addEventListener("timeupdate", () => {
    /* 交叉期间新歌那一路也在出声，但界面跟着旧歌走：只有 active 的进度能写 store。 */
    if (i !== active) return;
    if (!a.duration || !Number.isFinite(a.duration)) return;
    usePlayer.getState().setProgress(a.currentTime / a.duration);
  });

  a.addEventListener("ended", () => onDeckEnded(i));

  /*
   * 缓冲：网一慢声音就断了，可界面还写着「正在播放」，用户只会以为播放器坏了。
   * 等一会儿还没恢复才提示——起播与跳转时的正常缓冲不该闪一下环。
   */
  const holdBuffer = () => {
    if (i !== active) return;
    if (d.bufferTimer) return;
    d.bufferTimer = window.setTimeout(() => {
      d.bufferTimer = 0;
      if (i !== active || d.el.paused) return;
      usePlayer.getState().setBuffering(true);
      if (!d.stallTimer) {
        d.stallTimer = window.setTimeout(() => {
          d.stallTimer = 0;
          const s = usePlayer.getState();
          if (!s.buffering) return;
          s.setBuffering(false);
          s.markBadTrack("音源中断太久，已跳过");
        }, STALL_GIVE_UP_MS);
      }
    }, BUFFER_HINT_MS);
  };
  const clearBuffer = () => {
    if (d.bufferTimer) {
      window.clearTimeout(d.bufferTimer);
      d.bufferTimer = 0;
    }
    if (d.stallTimer) {
      window.clearTimeout(d.stallTimer);
      d.stallTimer = 0;
    }
    if (usePlayer.getState().buffering) usePlayer.getState().setBuffering(false);
  };
  a.addEventListener("waiting", holdBuffer);
  a.addEventListener("stalled", holdBuffer);
  a.addEventListener("playing", () => {
    if (i !== active) return;
    clearBuffer();
    startProgressLoop();
  });
  a.addEventListener("canplay", () => {
    if (i === active) clearBuffer();
  });
  a.addEventListener("emptied", () => {
    if (i === active) clearBuffer();
  });
  a.addEventListener("pause", () => {
    if (i !== active) return;
    clearBuffer();
    stopProgressLoop();
  });
  a.addEventListener("play", () => {
    if (i === active) startProgressLoop();
  });
  /*
   * 坏源不闷头停住，也不像旧版那样连跳六首才说话。
   * 换源途中（loadingFor 还是这首）的 error 是副产品，忽略。
   */
  a.addEventListener("error", () => {
    if (i !== active) {
      /* 叠进来的下一首坏了：放弃交叉，老歌照常放。 */
      if (cross && cross.to === i) cancelCrossfade();
      return;
    }
    const st = usePlayer.getState();
    const id = st.track.id;
    if (!id || !st.playing) return;
    if (loadingFor === id || !d.ready) return;
    d.ready = false;
    st.markBadTrack("这首歌放不出来（" + explainMediaError(a) + "）");
  });
  return d;
}

/**
 * 进度用 rAF 推，而不是等 timeupdate（它每秒才来四次，进度条看着一跳一跳）。
 * 变化小于千分之一就不写 store，免得每帧都触发整页重渲染。
 */
let progressRaf = 0;
function startProgressLoop() {
  if (progressRaf) return;
  if (document.hidden) return;
  let lastPaint = 0;
  const step = (now: number) => {
    progressRaf = 0;
    if (decks.length === 0) return;
    const a = decks[active]!.el;
    if (!a.src || a.paused || document.hidden || !a.duration || !Number.isFinite(a.duration)) return;
    if (now - lastPaint >= 32) {
      const p = a.currentTime / a.duration;
      if (Math.abs(p - usePlayer.getState().progress) > 0.001) {
        usePlayer.getState().setProgress(p);
      }
      lastPaint = now;
    }
    progressRaf = requestAnimationFrame(step);
  };
  progressRaf = requestAnimationFrame(step);
}

function stopProgressLoop() {
  if (!progressRaf) return;
  cancelAnimationFrame(progressRaf);
  progressRaf = 0;
}

function crossfadeSecSetting(): number {
  return normalizeCrossfadeSec(useSettings.getState().value.crossfadeSec);
}

/** 停掉并清空一路 deck（旧歌让位、取消交叉、坏源清理都用它）。 */
function stopDeck(d: Deck): void {
  if (d.watchdog) {
    window.clearTimeout(d.watchdog);
    d.watchdog = 0;
  }
  if (d.bufferTimer) {
    window.clearTimeout(d.bufferTimer);
    d.bufferTimer = 0;
  }
  if (d.stallTimer) {
    window.clearTimeout(d.stallTimer);
    d.stallTimer = 0;
  }
  d.el.pause();
  d.el.removeAttribute("src");
  d.el.load();
  d.trackId = null;
  d.ready = false;
  d.graced = false;
  setDeckLevel(d.el, 0);
}

/** 放弃正在准备或正在进行的交叉：叠进来的那一路停掉，主路电平还回目标音量。 */
function cancelCrossfade(): void {
  const c = cross;
  if (!c) return;
  crossSeq += 1;
  cross = null;
  if (promoteTimer) {
    window.clearTimeout(promoteTimer);
    promoteTimer = 0;
  }
  stopDeck(decks[c.to]!);
  const cur = decks[active]!;
  if (cur.el.getAttribute("src") !== null) setDeckLevel(cur.el, targetVolume);
}

/**
 * 看着离歌尾还剩不到一个档位，就把下一首叠进来。
 *
 * 用独立的 200ms 定时器而不是 rAF：窗口最小化或切到后台时 rAF 会停，
 * 可歌还在放，后台也该照样交叉。
 */
function maybeStartCrossfade(): void {
  if (cross || decks.length === 0) return;
  const st = usePlayer.getState();
  if (!st.playing || !st.track.id) return;
  const d = decks[active]!;
  const a = d.el;
  if (a.paused || a.ended || !a.src) return;
  const sec = crossfadeSecSetting();
  if (sec <= 0) return;
  /* 睡眠定时选了「播完当前曲后暂停」：别把下一首提前叠进来，让这一首干净放完再停。 */
  if (useSleepTimer.getState().mode === "endOfTrack") return;
  const nextIndex = nextIndexOnEnded(st);
  if (nextIndex === null) return;
  const next = st.queue[nextIndex];
  if (!next?.id) return;
  const go = shouldStartCrossfade({
    duration: a.duration,
    position: a.currentTime,
    crossfadeSec: sec,
    hasNext: true,
    isTrial: st.trial,
    playing: st.playing,
    busy: st.loading,
  });
  if (!go) return;
  void beginCrossfade(nextIndex, next);
}

/**
 * 等两路都真的在出声，再按「此刻还剩多少」起坡。
 * 取流与 play() 都要时间，触发时算好的剩余秒数到这里已经过时了。
 */
async function beginCrossfade(nextIndex: number, nextTrack: Track): Promise<void> {
  const seq = ++crossSeq;
  const from = active;
  const to = 1 - active;
  const old = decks[from]!;
  const inc = decks[to]!;
  if (inc.watchdog) {
    window.clearTimeout(inc.watchdog);
    inc.watchdog = 0;
  }
  inc.el.pause();
  inc.el.removeAttribute("src");
  inc.el.load();
  inc.trackId = nextTrack.id;
  inc.ready = false;
  inc.graced = false;
  setDeckLevel(inc.el, 0);
  cross = { seq, phase: "arming", from, to, nextIndex, nextId: nextTrack.id, track: nextTrack, ms: 0, startedAt: 0, info: null };

  let resolved: StreamResult;
  try {
    resolved = await resolveStream(nextTrack, { isStale: () => cross?.seq !== seq });
  } catch {
    if (cross?.seq === seq) cross = null;
    return;
  }
  if (cross?.seq !== seq) return;
  const c = cross;
  if (!c || c.seq !== seq) return;
  if (!resolved.url) {
    /* 下一首取不到地址：别打断正在放的老歌，等它自然放完走普通连播。 */
    cross = null;
    stopDeck(inc);
    return;
  }
  c.info = resolved;
  inc.el.src = /^https?:/i.test(resolved.url) ? remoteUrl(resolved.url) : resolved.url;
  inc.el.playbackRate = playbackRate;
  inc.el.currentTime = 0;
  const incId = nextTrack.id;
  if (inc.el.readyState >= 1) inc.ready = true;
  else
    inc.el.addEventListener(
      "loadedmetadata",
      () => {
        if (inc.trackId === incId) inc.ready = true;
      },
      { once: true },
    );

  resumeEq();
  try {
    await inc.el.play();
  } catch {
    if (cross?.seq === seq) cancelCrossfade();
    return;
  }
  if (cross?.seq !== seq) return;

  const remain = old.el.duration - old.el.currentTime;
  const span = crossfadeSpan({ remainingSec: remain, crossfadeSec: crossfadeSecSetting() });
  if (span <= 0) {
    cross = null;
    stopDeck(inc);
    return;
  }
  c.phase = "blending";
  c.ms = Math.max(50, Math.round(span * 1000));
  c.startedAt = performance.now();
  /* 等功率交叉：旧歌 cos 落、新歌 sin 升，合成功率守恒。 */
  rampDeckLevel(old.el, 0, c.ms, "equalPower");
  rampDeckLevel(inc.el, targetVolume, c.ms, "equalPower");
  schedulePromote(seq, c.ms);
}

/** 老歌要是卡在最后一帧不吐 ended（网断在歌尾），也不能让新歌一直当伴唱。 */
function schedulePromote(seq: number, ms: number): void {
  if (promoteTimer) window.clearTimeout(promoteTimer);
  promoteTimer = window.setTimeout(() => {
    promoteTimer = 0;
    if (cross && cross.seq === seq && cross.phase === "blending") promoteCrossfade();
  }, ms + 700);
}

/** 老歌放完（或到兜底时刻）：把主位让给已经淡进来的新歌，并通知 store 换曲。 */
function promoteCrossfade(): void {
  const c = cross;
  if (!c || c.phase !== "blending") return;
  cross = null;
  if (promoteTimer) {
    window.clearTimeout(promoteTimer);
    promoteTimer = 0;
  }
  const old = decks[c.from]!;
  const inc = decks[c.to]!;
  active = c.to;
  (window as unknown as { __audio?: HTMLAudioElement }).__audio = inc.el;
  /* 淡完的旧路 gain 已接近 0，再停掉不会「啪」一声。 */
  stopDeck(old);
  inc.ready = true;
  inc.graced = false;
  setDeckLevel(inc.el, targetVolume);
  promoted = { id: c.nextId, until: Date.now() + 1500 };

  const st = usePlayer.getState();
  /* 交叉这几秒里队列可能被换过（比如开了漫游）：按曲目 id 找回它的格子。 */
  let idx = st.queue[c.nextIndex] && st.queue[c.nextIndex]!.id === c.nextId ? c.nextIndex : -1;
  if (idx < 0) idx = st.queue.findIndex((t) => t.id === c.nextId);
  if (idx >= 0) st.onEnded(idx);
  else st.onEnded();
  const after = usePlayer.getState();
  if (c.info) {
    after.clearBadStreak();
    after.setQuality(c.info.level, c.info.provider ?? undefined);
    after.setTrial(c.info.trial);
  }
  if (after.notice?.action && after.notice.kind !== "trial") after.setNotice(null);
  const a = inc.el;
  if (a.duration && Number.isFinite(a.duration)) {
    after.setProgress(Math.min(1, a.currentTime / a.duration));
  }
  startProgressLoop();
  armWatchdog(c.nextId);
}

function onDeckEnded(i: number): void {
  const d = decks[i]!;
  if (i !== active) {
    /* 新歌比老歌剩下的还短（极少见）：它已经唱完了，直接让它接上。 */
    if (cross && cross.to === i && cross.phase === "blending") promoteCrossfade();
    return;
  }
  const c = cross;
  if (c) {
    if (c.phase === "blending" && c.from === i) {
      promoteCrossfade();
      return;
    }
    /* arming 阶段老歌先放完：来不及叠了，退回普通连播。 */
    cancelCrossfade();
  }
  naturalEnd(d);
}

/** 没有交叉可用时的自然播完：单曲循环、试听提示、列表到头，或让 store 换下一首。 */
function naturalEnd(d: Deck): void {
  const a = d.el;
  const st = usePlayer.getState();
  const wasTrial = st.trial;
  /*
   * 试听片段只有几十秒，放到头时这首歌其实还没唱完。
   * 不吭声就跳下一首，用户只会觉得「歌突然没了」，所以先把原因说出来。
   */
  if (wasTrial) {
    /*
     * 这条提示要留在屏幕上：紧接着自动换下一首，loadTrack 成功时会把带动作的
     * 普通提示撤掉，用户就只看见歌跳了、不知道为什么。kind 让新歌别清它。
     */
    st.setNotice({
      text: "试听片段已放完，完整版需要平台会员",
      tone: "info",
      kind: "trial",
      ttl: 9000,
      action: { label: "去登录", onClick: () => useView.getState().setView("account") },
    });
    st.setTrial(false);
  }
  /* 试听片段别拿去单曲循环：那不是循环一首歌，是循环半首歌。 */
  if (st.repeat === "one" && !wasTrial) {
    /* 单曲循环也是「自然放完一次」：记一笔给睡眠定时用；到点了就别再原地重播。 */
    st.markEnded();
    if (!usePlayer.getState().playing) return;
    a.currentTime = 0;
    st.setProgress(0);
    setDeckLevel(a, targetVolume);
    void a.play().catch(() => undefined);
    return;
  }
  const endedId = st.track.id;
  const endedIndex = st.index;
  st.onEnded();
  const after = usePlayer.getState();
  if (!after.playing) return;
  /* 换到别的曲目：useAudioSync 的 [track] effect 会调 loadTrack 接上。 */
  if (after.track.id !== endedId) return;
  if (after.index === endedIndex) {
    /* 队列里只有这一首而列表循环：原地重来。 */
    a.currentTime = 0;
    after.setProgress(0);
    setDeckLevel(a, targetVolume);
    void a.play().catch(() => undefined);
    return;
  }
  /* 同一首在队列里连着出现：store 换了格子但曲目 id 没变，[track] effect 未必会跑。 */
  void loadTrack(after.track);
}

/**
 * 把逐家失败的原因说成一句人话。
 *
 * 同一首歌几家都取不到时，只说最后一家的原因会误导人（「酷狗要登录」
 * 听起来像酷狗独有的问题，其实是三家都没登录），所以登录类的失败合并说。
 */
function explain(failures: { provider: SourceId; message: string }[]): NoticeInfo | null {
  if (failures.length === 0) return null;
  const login = failures.filter((f) => f.message.includes("登录"));
  if (login.length >= 2) {
    const names = login.map((f) => SOURCE_LABEL[f.provider]).join("、");
    return {
      text: names + "需登录后播放",
      tone: "warn",
      action: { label: "去登录", onClick: () => useView.getState().setView("account") },
    };
  }
  /* 超时是网络/上游的事，说出具体是这家挂了会误导人 */
  const timeouts = failures.filter((f) => f.message.includes("响应超时"));
  if (timeouts.length >= 2) {
    return { text: "音源响应超时，检查网络后再试", tone: "warn" };
  }
  return { text: failures[failures.length - 1]!.message, tone: "error" };
}

/** 浏览器给的媒体错误码说人话。 */
function explainMediaError(a: HTMLAudioElement): string {
  const code = a.error?.code;
  if (code === 1) return "播放被中止";
  if (code === 2) return "网络中断";
  if (code === 3) return "解码失败";
  if (code === 4) return "地址失效或格式不支持";
  return "未知原因";
}

/** 地址到手、src 换了，但就是不出声的那种流不会报 error，只能自己数秒。 */
function armWatchdog(id: string): void {
  const d = decks[active]!;
  if (d.watchdog) window.clearTimeout(d.watchdog);
  d.watchdog = window.setTimeout(() => {
    d.watchdog = 0;
    const st = usePlayer.getState();
    if (d.ready || !st.playing || st.track.id !== id || decks[active] !== d) return;
    /*
     * 字节已经在进来、只是还没到 canplay：这是网慢，不是源坏。
     * 再宽限一轮，别把慢网当坏源跳过去。
     */
    if (!d.graced && (d.el.readyState >= 1 || d.el.buffered.length > 0)) {
      d.graced = true;
      armWatchdog(id);
      return;
    }
    st.markBadTrack("这首歌加载超时，已跳过");
  }, WATCHDOG_MS);
}

export async function loadTrack(track: Track): Promise<boolean> {
  if (!track.id) return false;
  const a = activeEl();
  if (!window.aurora?.provider) return false;
  if (candidatesOf(track).length === 0) return false;

  const d = decks[active]!;
  /* 交叉淡入刚把这首让上来：store 跟着换曲时不必重装，否则会把已经放了几秒的新歌拨回 0。 */
  if (promoted && promoted.id === track.id && Date.now() < promoted.until && d.trackId === track.id && d.ready) {
    return true;
  }
  /* 同一首正在取流：重复的 effect 调用不该再发一轮请求。 */
  if (loadingFor === track.id) return true;
  if (cross) cancelCrossfade();

  const seq = ++loadSeq;
  loadingFor = track.id;
  d.trackId = track.id;
  d.ready = false;
  d.graced = false;
  if (d.watchdog) {
    window.clearTimeout(d.watchdog);
    d.watchdog = 0;
  }
  /* 取流可能要几秒（问地址 + 探针），这期间界面得看得出在忙。 */
  usePlayer.getState().setLoading(true);
  /* 换曲时上一首的缓冲环不该留在新歌上。 */
  usePlayer.getState().setBuffering(false);
  if (seq === loadSeq) setDeckLevel(a, targetVolume);
  /*
   * 本地下载 → 按平台优先级逐家问地址。每家都有超时、整首有总预算，
   * 这一段全在 resolveStream 里：上游卡住时不能一直等。
   */
  const resolved = await resolveStream(track, { isStale: () => seq !== loadSeq });
  if (resolved.stale || seq !== loadSeq) {
    /* 被切歌打断：新那首会自己把 loading 置真，别在这里清掉造成闪烁。 */
    if (seq === loadSeq) {
      loadingFor = null;
      usePlayer.getState().setLoading(false);
    }
    return false;
  }

  if (!resolved.url) {
    /* 点了没声必须有解释：是版权下架、需要登录，还是网络 */
    const st = usePlayer.getState();
    st.setTrial(false);
    const why = explain(resolved.failures);
    if (why?.action) {
      /* 登录类失败：跳下一首也是白跳，停在原地给个去登录的入口。 */
      st.setNotice(why);
      st.pause();
    } else {
      /* 版权/假流/超时：按坏源处理，能跳就跳；连着两首都坏才停下来把原因说清楚。 */
      st.markBadTrack(why?.text ?? "暂时无法获取音源");
    }
    if (seq === loadSeq) {
      loadingFor = null;
      st.setLoading(false);
    }
    return false;
  }

  const st = usePlayer.getState();
  /* 地址是真的：连续失败计数清零，试听标记跟着这一首走 */
  st.clearBadStreak();
  /* 设置页承诺「播放条显示实际拿到的档位」，档位就从这里带出去 */
  st.setQuality(resolved.level, resolved.provider ?? undefined);
  st.setTrial(resolved.trial);
  /*
   * 上一首停在「放不出来 + 重试」的提示要撤掉，否则新歌正常播着还挂着错误。
   * 但只撤带动作的那种：「已跳到下一首」这类信息得留几秒，用户才知道刚才发生了什么。
   */
  if (st.notice?.action && st.notice.kind !== "trial") st.setNotice(null);

  a.src = /^https?:/i.test(resolved.url) ? remoteUrl(resolved.url) : resolved.url;
  a.playbackRate = playbackRate;
  a.currentTime = 0;
  setDeckLevel(a, targetVolume);

  const markReady = () => {
    if (d.trackId === track.id && seq === loadSeq) d.ready = true;
  };
  if (a.readyState >= 1) markReady();
  else a.addEventListener("loadedmetadata", markReady, { once: true });

  /*
   * 接着上次的位置放。
   *
   * 只在「恢复出来的那一首」上做：用户主动点别的歌是从头开始的，
   * 而启动时 store 已经把这歌设成当前曲目，progress 也一并恢复过。
   */
  const saved = loadLast();
  if (saved && saved.track.id === track.id && saved.progress > 0.01) {
    const restore = () => {
      if (seq !== loadSeq) return;
      if (!a.duration || !Number.isFinite(a.duration)) return;
      a.currentTime = saved.progress * a.duration;
      usePlayer.getState().setProgress(saved.progress);
    };
    if (a.readyState >= 1) restore();
    else a.addEventListener("loadedmetadata", restore, { once: true });
  } else {
    usePlayer.getState().setProgress(0);
  }

  if (usePlayer.getState().playing) {
    playAudio();
    armWatchdog(track.id);
  }
  /* 取流结束：之后 error / 看门狗看到 loadingFor 为空，才知道这已经是「在播的那首」。 */
  if (seq === loadSeq) {
    loadingFor = null;
    usePlayer.getState().setLoading(false);
  }
  return true;
}

/**
 * 换档重取流。
 *
 * 音质是取流参数，换档只能向平台重新要一次地址；进度与播放状态由这里接管，
 * 不让 loadTrack 的重置把它抹掉。
 */
export async function reloadStream(track: Track): Promise<boolean> {
  const a = activeEl();
  const at = a.currentTime;
  const wasPlaying = usePlayer.getState().playing;
  /* 换了档地址就不一样：留着旧档那份会让「换档」变成原地不动。 */
  clearWarm();
  const ok = await loadTrack(track);
  if (!ok) return false;
  const restore = () => {
    if (at > 0.2 && Number.isFinite(a.duration) && a.duration > 0) {
      a.currentTime = Math.min(at, Math.max(0, a.duration - 0.5));
      usePlayer.getState().setProgress(a.currentTime / a.duration);
    }
    if (wasPlaying) playAudio();
  };
  if (a.readyState >= 1) restore();
  else a.addEventListener("loadedmetadata", restore, { once: true });
  return true;
}

/** 起停不参与淡化：手动切歌直接换，点暂停直接停。交叉只发生在连播路径上。 */
export function playAudio(): void {
  const a = activeEl();
  /*
   * 没有可用地址时直接 play() 只会静默失败：界面写着「正在播放」，耳朵里什么也没有。
   * 上一首取流失败后再点播放走的就是这条路，所以这里老老实实重新取一次。
   */
  if (!a.src || a.error) {
    const st = usePlayer.getState();
    if (st.track?.id) {
      void loadTrack(st.track);
      return;
    }
    st.pause();
    return;
  }
  /* context 可能起在 suspended，第一次播放时恢复，否则图里没有信号 */
  resumeEq();
  void a.play().catch(() => undefined);
}

export function pauseAudio(): void {
  /* 交叉到一半用户点了暂停：两路都停，叠进来的那一路丢掉，主路电平还回去。 */
  if (cross) cancelCrossfade();
  activeEl().pause();
}

export function setVolume(v: number): void {
  targetVolume = Math.min(1, Math.max(0, v));
  const a = activeEl();
  if (cross) {
    /* 正在交叉：主路还听得见，先跟上新音量；新路那一半在让位时归位。 */
    if (cross.phase === "arming") setDeckLevel(a, targetVolume);
    return;
  }
  /* 音量本身的平滑与开关无关：直接跳变会「啪」一声，这是防止爆音，不是淡化。 */
  rampDeckLevel(a, targetVolume, 220, "linear");
}

/** 倍速。切歌不重置 —— 连着听一个语速才符合预期。 */
export function setRate(rate: number): void {
  playbackRate = RATES.includes(rate) ? rate : 1;
  ensureDecks();
  for (const d of decks) d.el.playbackRate = playbackRate;
}

export function nextRate(current: number): number {
  const at = RATES.indexOf(current);
  return RATES[(at + 1) % RATES.length] ?? 1;
}

export function seekAudio(ratio: number): void {
  if (cross) cancelCrossfade();
  const a = activeEl();
  if (!a.duration || !Number.isFinite(a.duration)) return;
  a.currentTime = Math.max(0, Math.min(1, ratio)) * a.duration;
  usePlayer.getState().setProgress(Math.max(0, Math.min(1, ratio)));
}
