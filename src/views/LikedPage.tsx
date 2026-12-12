import { useEffect, useMemo, useRef, useState } from "react";
import { usePlatformLikes } from "../features/library/likes";
import { mergeTracks } from "../features/library/merge";
import { useView } from "../app/view";
import { TrackList } from "../ui/TrackList";
import { TrackSkeleton } from "../ui/TrackSkeleton";

/** 一屏一百二十行：再多就得等 React 一行一行建 DOM 了。 */
const CHUNK = 120;

/**
 * 喜欢页只放平台账号里的红心。
 *
 * 本机文件没有「喜欢」这件事——本地只有下载，所以下载过的歌不会出现在这里，
 * 本地那枚心标也不再混进来。数字与首页快捷卡、侧栏计数共用同一份平台账。
 * 页头与其它库页一致，直接进列表。
 */
export function LikedPage() {
  const tracks = usePlatformLikes((s) => s.tracks);
  const loading = usePlatformLikes((s) => s.loading);
  const setView = useView((s) => s.setView);

  /* 先合并再切：合并键是「歌名 + 第一艺人」，切在合并之前会把同一首歌拆成两行。 */
  const rows = useMemo(() => mergeTracks(tracks), [tracks]);

  /* 红心六百多首的账号，一次全画要卡两百多毫秒。先画一屏，滚到底再续一屏，
     卡顿摊进滚动里，点进这一页立刻就有内容。 */
  const [shown, setShown] = useState(CHUNK);
  const moreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setShown(CHUNK);
  }, [tracks]);

  useEffect(() => {
    if (shown >= rows.length) return;
    const el = moreRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setShown((n) => Math.min(rows.length, n + CHUNK));
        }
      },
      { root: el.closest(".main"), rootMargin: "900px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [shown, rows.length]);

  /* 平台那边要把几百条红心排几家、翻几页才回来，慢的时候十几秒。
     先按真实行高占上几行，别让这一页只挂一句「正在加载」。 */
  if (tracks.length === 0 && loading) {
    return (
      <div className="page">
        <TrackSkeleton rows={12} />
      </div>
    );
  }

  if (tracks.length === 0) {
    return (
      <div className="page">
        <div className="lib-void">
          <p className="lib-void-text">
            {loading ? "正在加载喜欢的音乐" : "登录后显示平台收藏的歌曲。"}
          </p>
          {!loading ? (
            <button className="btn" onClick={() => setView("account")}>
              去登录
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <TrackList tracks={rows.slice(0, shown)} />
      {shown < rows.length ? (
        <div className="lib-more" ref={moreRef}>
          正在加载更多
        </div>
      ) : null}
    </div>
  );
}
