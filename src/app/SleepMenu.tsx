import { useState } from "react";
import { Icon } from "../ui/Icon";
import { SLEEP_MINUTES, formatRemaining } from "../features/player/sleepCore";
import { useSleepTimer } from "../features/player/sleepTimer";

/**
 * 睡眠定时菜单：播放条工具区里的一颗时钟按钮，点开向上弹出档位。
 * 自包含、无 props；菜单开合留在组件里，定时状态与倒计时全走 useSleepTimer。
 * 样式复用播放条既有类（.pb-quality-wrap / .q-mask / .q-menu / .q-item / .q-foot），不另写 CSS。
 */
export function SleepMenu() {
  const [open, setOpen] = useState(false);
  const mode = useSleepTimer((s) => s.mode);
  const remainingMs = useSleepTimer((s) => s.remainingMs);
  /** duration 模式所选档位；和 SLEEP_MINUTES 比出当前高亮项。 */
  const minutes = useSleepTimer((s) => s.minutes);

  const title =
    mode === "duration"
      ? "睡眠定时 · 剩余 " + formatRemaining(remainingMs ?? 0)
      : mode === "endOfTrack"
        ? "播完当前曲后暂停"
        : "睡眠定时";

  const choose = (which: string) => {
    const timer = useSleepTimer.getState();
    if (which === "off") timer.cancel();
    else if (which === "end") timer.setEndOfTrack();
    else timer.setMinutes(Number(which));
    setOpen(false);
  };

  return (
    <span className="pb-quality-wrap sleep-wrap">
      <button
        className={"icon-btn" + (mode !== "off" ? " on-accent" : "")}
        type="button"
        data-act="sleep"
        aria-label="睡眠定时"
        aria-haspopup="menu"
        aria-expanded={open}
        title={title}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="clock" size={16} />
      </button>
      {open && (
        <>
          <div className="q-mask" aria-hidden="true" onClick={() => setOpen(false)} />
          <div className="q-menu" role="menu">
            <p className="q-head">{title}</p>
            <button
              className={"q-item" + (mode === "off" ? " on" : "")}
              type="button"
              role="menuitemradio"
              aria-checked={mode === "off"}
              data-sleep="off"
              aria-label="关闭睡眠定时"
              onClick={() => choose("off")}
            >
              <span className="q-name">关闭</span>
            </button>
            {SLEEP_MINUTES.map((m) => {
              const active = mode === "duration" && minutes === m;
              return (
                <button
                  key={m}
                  className={"q-item" + (active ? " on" : "")}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  data-sleep={String(m)}
                  aria-label={`睡眠定时 ${m} 分钟`}
                  onClick={() => choose(String(m))}
                >
                  <span className="q-name">{m} 分钟</span>
                </button>
              );
            })}
            <button
              className={"q-item" + (mode === "endOfTrack" ? " on" : "")}
              type="button"
              role="menuitemradio"
              aria-checked={mode === "endOfTrack"}
              data-sleep="end"
              aria-label="播完当前曲后暂停"
              onClick={() => choose("end")}
            >
              <span className="q-name">播完当前曲</span>
            </button>
            <p className="q-foot">到点自动暂停播放</p>
          </div>
        </>
      )}
    </span>
  );
}
