// Douyin (抖音) logic of the agent, ported from the douyin_collect project
// (https://github.com/textworld/douyin_collect):
//
//   1. Resolve a Douyin URL (a bookmark's short or long link) to the numeric
//      `aweme_id`.
//   2. Ask TikHub (douyin/web/fetch_one_video) for the video metadata, which
//      includes a watermarked play URL.
//   3. Turn it into a watermark-free URL by replacing `playwm` with `play`.

export const DOUYIN_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/121.0.2277.107 " +
  "Version/17.0 Mobile/15E148 Safari/604.1";

const AWEME_ID_PATTERN = /\/(?:video|note)\/(\d{15,22})/;

/** Pulls an aweme id out of an arbitrary string (a URL, a redirect location ...). */
export function extractAwemeId(text: string): string | null {
  const match = AWEME_ID_PATTERN.exec(text);
  if (match) {
    return match[1];
  }
  // Some redirects carry the id as the last path segment instead.
  const lastSegment = text.split("?")[0].trim().split("/").pop() ?? "";
  return /^\d{15,22}$/.test(lastSegment) ? lastSegment : null;
}

/**
 * The watermarked play URL carries `playwm` in its path; the same URL with
 * `play` serves the video without the watermark.
 */
export function stripDouyinWatermark(playUrl: string): string {
  return playUrl.replace("playwm", "play");
}

/**
 * Recursively finds `play_addr.url_list[0]` in a TikHub response, the same
 * walk the douyin_collect CLI does over its (sometimes deeply nested) payload.
 */
export function findPlayUrl(data: unknown, depth = 0): string | null {
  if (depth > 10 || data === null || typeof data !== "object") {
    return null;
  }
  if ("play_addr" in data) {
    const urls = (data as { play_addr?: { url_list?: unknown } }).play_addr
      ?.url_list;
    if (Array.isArray(urls)) {
      const first = urls.find((url): url is string => typeof url === "string");
      if (first) {
        return first;
      }
    }
  }
  for (const value of Object.values(data as Record<string, unknown>)) {
    if (value !== null && typeof value === "object") {
      const found = findPlayUrl(value, depth + 1);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

/**
 * Resolves a Douyin URL to its aweme id by following redirects manually and
 * stopping as soon as a URL (or the location header) carries the id — this
 * avoids downloading the full share page, like douyin_collect does.
 */
export async function resolveAwemeId(
  rawUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  const direct = extractAwemeId(rawUrl);
  if (direct) {
    return direct;
  }

  let current = rawUrl;
  for (let hop = 0; hop < 5; hop++) {
    const response = await fetch(current, {
      method: "GET",
      headers: { "User-Agent": DOUYIN_USER_AGENT },
      redirect: "manual",
      signal: signal
        ? AbortSignal.any([AbortSignal.timeout(15_000), signal])
        : AbortSignal.timeout(15_000),
    });
    const location = response.headers.get("location");
    if (location) {
      const fromLocation = extractAwemeId(location);
      if (fromLocation) {
        return fromLocation;
      }
      current = new URL(location, current).toString();
      continue;
    }
    // The chain ended without a redirect: the final URL is all we have.
    const fromUrl = extractAwemeId(current);
    if (fromUrl) {
      return fromUrl;
    }
    break;
  }
  throw new Error(`Couldn't extract an aweme id from the Douyin URL ${rawUrl}`);
}
