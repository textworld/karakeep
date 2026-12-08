// Fetches the metadata of Douyin (抖音) links through the TikHub API.
//
// A browser crawl of a Douyin page usually only gets a login wall or a
// verification page, so the bookmark ends up without a title. TikHub proxies
// Douyin's web API instead, which returns the video's description, author and
// cover for any aweme id.

import type { SiteApiPage, SiteHandler } from "./types";
import type { CrawlContext } from "../common";
import type { DouyinVideoDetail } from "./douyinUtils";
import {
  firstAddressUrl,
  parseDouyinUrl,
  resolveDouyinAwemeId,
} from "./douyinUtils";
import { escapeHtml } from "./utils";
import { TikHubClient } from "./tikhub";

const DOUYIN_PUBLISHER = "抖音";
const DOUYIN_FAVICON = "https://www.douyin.com/favicon.ico";

const MAX_DESCRIPTION_LENGTH = 500;

/** Converts a Unix timestamp (in seconds) to an ISO date. */
function toIsoDate(seconds: number | null | undefined): string | null {
  if (!seconds) {
    return null;
  }
  const date = new Date(seconds * 1000);
  return isNaN(date.getTime()) ? null : date.toISOString();
}

export class DouyinSiteHandler implements SiteHandler {
  readonly name = "TikHub (Douyin)";

  constructor(private readonly client: TikHubClient) {}

  matches(url: URL): boolean {
    return parseDouyinUrl(url.toString()) !== null;
  }

  async fetch(ctx: CrawlContext): Promise<SiteApiPage> {
    const target = parseDouyinUrl(ctx.url);
    if (!target) {
      throw new Error(`Not a Douyin URL that can be fetched: ${ctx.url}`);
    }
    const awemeId = await resolveDouyinAwemeId(
      ctx.url,
      ctx.runProxy,
      ctx.abortSignal,
    );
    const detail = await this.fetchVideoDetail(awemeId, ctx);

    const description = (detail.desc ?? "").trim() || null;
    const truncated =
      description && description.length > MAX_DESCRIPTION_LENGTH
        ? `${description.slice(0, MAX_DESCRIPTION_LENGTH).trimEnd()}…`
        : description;

    // The description is the whole content a Douyin link has to offer.
    const content = description
      ? `<p class="douyin-description">${escapeHtml(description)}</p>`
      : "";

    return {
      metadata: {
        title: description ?? `抖音视频 ${awemeId}`,
        description: truncated,
        image:
          firstAddressUrl(detail.video?.cover) ??
          firstAddressUrl(detail.video?.origin_cover),
        logo: DOUYIN_FAVICON,
        author: detail.author?.nickname ?? null,
        publisher: DOUYIN_PUBLISHER,
        datePublished: toIsoDate(detail.create_time),
        dateModified: null,
      },
      content,
    };
  }

  private async fetchVideoDetail(
    awemeId: string,
    ctx: CrawlContext,
  ): Promise<DouyinVideoDetail> {
    const data = await this.client.get<{ aweme_detail?: DouyinVideoDetail }>(
      "/api/v1/douyin/web/fetch_one_video",
      { aweme_id: awemeId },
      ctx.abortSignal,
    );
    if (!data?.aweme_detail) {
      throw new Error(
        `TikHub returned no video data for the Douyin aweme id ${awemeId} (it may have been deleted or restricted)`,
      );
    }
    return data.aweme_detail;
  }
}
