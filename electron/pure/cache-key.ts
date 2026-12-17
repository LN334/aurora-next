/**
 * 媒体缓存键：平台 + 曲目 + 档位。
 *
 * 同一首歌不同档位拿到的是不同音频（标准/无损、试听片段/整曲），
 * 不带档位的话换了档也还是命中旧档那一份。旧版本留下的 `平台:曲目`
 * （两段、无档位）键不再命中：那时候可能把试听片段也落了盘，一律当作不可信。
 */
export function mediaCacheKey(provider: string, nativeId: string, quality: string): string {
  return provider + ":" + nativeId + ":" + quality;
}
