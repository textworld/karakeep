// Douyin (抖音) helpers, shared by the site handler (metadata) and the video
// downloader (watermark-free download). The approach mirrors the one proven by
// the douyin_collect project (https://github.com/textworld/douyin_collect):
//
//   1. Resolve the bookmark's URL (a share text's short link, a long link or a
//      bare aweme id) to Douyin's numeric `aweme_id`.
//   2. Ask the TikHub API (douyin/web/fetch_one_video) for the video's
//      metadata, which includes a watermarked play URL.
//   3. Turn the watermarked play URL into a watermark-free one by replacing
//      `playwm` with `play` in it.

import { resolveValidatedRedirectUrl } from "../../../network";

/** The user agent douyin.com's web and media servers accept. */
export const DOUYIN_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/121.0.2277.107 " +
  "Version/17.0 Mobile/15E148 Safari/604.1";

const AWEME_ID_PATTERN = /\/(?:video|note)\/(\d{15,22})/;

export type DouyinTarget =
  /** A long link: https://www.douyin.com/video/<aweme id> (or /note/...). */
  | { type: "video" | "note"; awemeId: string }
  /**
   * A short link: https://v.douyin.com/<code>. Its aweme id can only be
   * resolved by following the redirect.
   */
  | { type: "share" };

/**
 * Whether the URL belongs to one of Douyin's domains, so that a bare aweme id
 * in it can be extracted without any redirect resolution.
 */
export function isDouyinUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  const hostname = url.hostname.toLowerCase();
  return (
    hostname === "douyin.com" ||
    hostname.endsWith(".douyin.com") ||
    hostname === "iesdouyin.com" ||
    hostname.endsWith(".iesdouyin.com")
  );
}

/**
 * Extracts the id of the Douyin entity a URL points to, or null when the URL
 * isn't one this integration handles (either another Douyin page kind, or a
 * URL of a different site).
 */
export function parseDouyinUrl(rawUrl: string): DouyinTarget | null {
  if (!isDouyinUrl(rawUrl)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }

  const match = AWEME_ID_PATTERN.exec(url.pathname);
  if (match) {
    return {
      type: url.pathname.startsWith("/note/") ? "note" : "video",
      awemeId: match[1],
    };
  }

  // v.douyin.com/<code> is the short link of the share text. Other kinds of
  // Douyin pages (users, lives, ...) have no video to download.
  if (
    url.hostname.toLowerCase() === "v.douyin.com" &&
    url.pathname.length > 1
  ) {
    return { type: "share" };
  }

  return null;
}

/** Pulls an aweme id out of an arbitrary string (a redirect location or an HTML body). */
export function extractAwemeId(text: string): string | null {
  const match = AWEME_ID_PATTERN.exec(text);
  if (match) {
    return match[1];
  }
  // Some redirects land on a URL that carries the id as its last path
  // segment instead (e.g. /share/video/<id> without the /video/ prefix).
  const lastSegment = text.split("?")[0].trim().split("/").pop() ?? "";
  return /^\d{15,22}$/.test(lastSegment) ? lastSegment : null;
}

/**
 * Resolves a Douyin URL to its aweme id. Long links are parsed locally; short
 * links need their redirect followed. Throws when no id can be extracted.
 */
export async function resolveDouyinAwemeId(
  rawUrl: string,
  runProxy: Parameters<typeof resolveValidatedRedirectUrl>[2],
  signal?: AbortSignal,
): Promise<string> {
  const target = parseDouyinUrl(rawUrl);
  if (target?.type !== "share" && target?.awemeId) {
    return target.awemeId;
  }

  // The redirect chain of a short link ends on a /video/<id> page (either
  // www.douyin.com's or www.iesdouyin.com's share page). resolveValidatedRedirectUrl
  // follows it with the SSRF validation the crawler applies everywhere else.
  const resolved = await resolveValidatedRedirectUrl(
    rawUrl,
    { headers: { "User-Agent": DOUYIN_USER_AGENT }, signal },
    runProxy,
  );
  const awemeId =
    extractAwemeId(resolved.toString()) ??
    extractAwemeId(resolved.pathname + resolved.search);
  if (!awemeId) {
    throw new Error(
      `Couldn't extract an aweme id from the Douyin URL ${rawUrl}`,
    );
  }
  return awemeId;
}

interface DouyinPlayAddr {
  url_list?: unknown;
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
    const urls = (data as { play_addr?: DouyinPlayAddr }).play_addr?.url_list;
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
 * The watermarked play URL carries `playwm` in its path; the same URL with
 * `play` serves the video without the watermark.
 */
export function stripDouyinWatermark(playUrl: string): string {
  return playUrl.replace("playwm", "play");
}

/** Recursively finds the first string value of `field` in a TikHub response. */
export function findField(
  data: unknown,
  field: string,
  depth = 0,
): string | null {
  if (depth > 10 || data === null || typeof data !== "object") {
    return null;
  }
  const value = (data as Record<string, unknown>)[field];
  if (typeof value === "string" && value) {
    return value;
  }
  for (const child of Object.values(data as Record<string, unknown>)) {
    if (child !== null && typeof child === "object") {
      const found = findField(child, field, depth + 1);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

/** The shape of douyin/web/fetch_one_video's `data` field. */
export interface DouyinVideoDetail {
  aweme_id?: string;
  desc?: string;
  create_time?: number;
  author?: { nickname?: string };
  video?: {
    play_addr?: DouyinPlayAddr;
    cover?: DouyinPlayAddr;
    origin_cover?: DouyinPlayAddr;
    duration?: number;
  };
}

/** The first URL of a play/cover address block. */
export function firstAddressUrl(
  addr: DouyinPlayAddr | undefined,
): string | null {
  const urls = addr?.url_list;
  if (Array.isArray(urls)) {
    const first = urls.find((url): url is string => typeof url === "string");
    if (first) {
      return first;
    }
  }
  return null;
}
