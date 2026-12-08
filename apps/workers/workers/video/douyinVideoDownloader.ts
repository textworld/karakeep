// Downloads Douyin (抖音) videos without their watermark. Used by the video
// worker in place of yt-dlp, which only supports Douyin unreliably.
//
// The download is a plain HTTPS fetch of the watermark-free play URL that
// TikHub's douyin/web/fetch_one_video endpoint returns, with a Douyin-friendly
// user agent and referer. That's the same recipe the douyin_collect project
// (https://github.com/textworld/douyin_collect) ships as its default method.

import fs from "fs";
import path from "path";
import { Readable } from "stream";
import type { ReadableStream as WebReadableStream } from "stream/web";
import { pipeline } from "stream/promises";

import serverConfig from "@karakeep/shared/config";
import logger from "@karakeep/shared/logger";

import type { DouyinVideoDetail } from "../crawler/siteHandlers/douyinUtils";
import {
  DOUYIN_USER_AGENT,
  findPlayUrl,
  parseDouyinUrl,
  resolveDouyinAwemeId,
  stripDouyinWatermark,
} from "../crawler/siteHandlers/douyinUtils";
import { TikHubClient } from "../crawler/siteHandlers/tikhub";
import { fetchWithProxy } from "../../network";
import type { VideoDownloader } from "./common";
import { deleteVideoFile, VIDEO_TMP_FOLDER } from "./common";

interface DouyinDownloadContext {
  jobId: string;
  url: string;
  signal: AbortSignal;
}

async function fetchDouyinVideoDetail(
  client: TikHubClient,
  awemeId: string,
  { signal }: Pick<DouyinDownloadContext, "signal">,
): Promise<DouyinVideoDetail> {
  const data = await client.get<{ aweme_detail?: DouyinVideoDetail }>(
    "/api/v1/douyin/web/fetch_one_video",
    { aweme_id: awemeId },
    signal,
  );
  if (!data?.aweme_detail) {
    throw new Error(
      `TikHub returned no video data for the Douyin aweme id ${awemeId} (it may have been deleted or restricted)`,
    );
  }
  return data.aweme_detail;
}

export const douyinVideoDownloader: VideoDownloader = {
  download: async ({ jobId, url, runProxy, assetId, abortSignal }) => {
    if (!serverConfig.tikhub.apiKey) {
      return {
        status: "skipped",
        reason: "Douyin video downloads need TIKHUB_API_KEY to be configured",
      };
    }
    if (!parseDouyinUrl(url)) {
      return {
        status: "skipped",
        reason: `"${url}" isn't a Douyin video URL`,
      };
    }

    const client = new TikHubClient(
      serverConfig.tikhub.apiKey,
      serverConfig.tikhub.baseUrl,
      serverConfig.tikhub.timeoutSec * 1000,
    );

    let awemeId: string;
    try {
      awemeId = await resolveDouyinAwemeId(url, runProxy, abortSignal);
    } catch (error) {
      return {
        status: "skipped",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    let detail: DouyinVideoDetail;
    try {
      detail = await fetchDouyinVideoDetail(client, awemeId, {
        signal: abortSignal,
      });
    } catch (error) {
      return {
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    const watermarkedUrl = findPlayUrl(detail);
    if (!watermarkedUrl) {
      return {
        status: "failed",
        reason: `TikHub's response for the Douyin video ${awemeId} has no play URL`,
      };
    }
    const videoUrl = stripDouyinWatermark(watermarkedUrl);

    await fs.promises.mkdir(VIDEO_TMP_FOLDER, { recursive: true });
    const assetPath = path.join(VIDEO_TMP_FOLDER, `${assetId}.mp4`);

    try {
      const response = await fetchWithProxy(
        videoUrl,
        {
          headers: {
            "User-Agent": DOUYIN_USER_AGENT,
            Referer: "https://www.douyin.com/",
          },
          signal: abortSignal,
        },
        runProxy,
      );
      if (!response.ok || !response.body) {
        return {
          status: "failed",
          reason: `The Douyin play URL responded with status ${response.status}`,
        };
      }

      const maxSizeBytes =
        serverConfig.crawler.maxVideoDownloadSize * 1024 * 1024;
      const contentLength = Number(response.headers.get("content-length") ?? 0);
      const stream = Readable.fromWeb(
        response.body as unknown as WebReadableStream<Uint8Array>,
      );
      if (maxSizeBytes > 0 && contentLength > maxSizeBytes) {
        stream.destroy();
        return {
          status: "skipped",
          reason: `The Douyin video ${awemeId} is ${(contentLength / 1024 / 1024).toFixed(1)}MB, over the ${(maxSizeBytes / 1024 / 1024).toFixed(0)}MB download limit`,
        };
      }

      await pipeline(stream, fs.createWriteStream(assetPath));
    } catch (error) {
      await deleteVideoFile(jobId, assetId);
      if (abortSignal.aborted) {
        // The job is being cancelled (or timed out): surface the abort so the
        // queue treats it as such, instead of a permanent failure.
        throw error;
      }
      return {
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    }

    logger.info(
      `[VideoCrawler][${jobId}] Finished downloading the watermark-free Douyin video ${awemeId} from "${url}" to "${assetPath}"`,
    );
    return { status: "downloaded", path: assetPath };
  },
};
