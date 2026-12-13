// The task worker: processes one claimed video download task end to end.
//
//   claim → resolve the aweme id → TikHub fetch_one_video → download the
//   watermark-free video → upload it as an asset → ASR (optional) → complete
//
// ASR failures don't lose the video: the task is completed without a
// transcript. Only download/reporting failures mark the task as failed.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import type { VideoTask } from "./karakeep";
import { TikHubClient } from "./tikhub";
import {
  DOUYIN_USER_AGENT,
  findPlayUrl,
  resolveAwemeId,
  stripDouyinWatermark,
} from "./douyin";
import { AsrError, transcribeFile } from "./asr";
import type { AsrConfig } from "./asr";
import { KarakeepApi } from "./karakeep";
import type { QiniuOss } from "./oss";

interface AgentDeps {
  karakeep: KarakeepApi;
  tikhub: TikHubClient;
  asrConfig: AsrConfig | null;
  videoMaxSizeBytes: number;
  /** When set, videos go to the bucket and are reported as an ossUrl. */
  oss: QiniuOss | null;
}

/** The pieces of TikHub's fetch_one_video response the agent uses. */
interface AwemeDetail {
  desc?: string;
  video?: {
    duration?: number;
    cover?: { url_list?: string[] };
    origin_cover?: { url_list?: string[] };
  };
}

export async function processTask(
  task: VideoTask,
  deps: AgentDeps,
  log: (message: string) => void = () => {
    // Default: don't log.
  },
): Promise<void> {
  log(`Processing the task ${task.id} for "${task.url}"`);

  const awemeId = task.awemeId ?? (await resolveAwemeId(task.url));
  log(`Resolved the aweme id ${awemeId}`);

  const detail = await deps.tikhub.get<{
    aweme_detail?: AwemeDetail;
  }>("/api/v1/douyin/web/fetch_one_video", { aweme_id: awemeId });
  const awemeDetail = detail?.aweme_detail;
  if (!awemeDetail) {
    throw new Error(
      `TikHub returned no video data for the aweme id ${awemeId} (it may have been deleted or restricted)`,
    );
  }

  const watermarkedUrl = findPlayUrl(awemeDetail);
  if (!watermarkedUrl) {
    throw new Error(
      `TikHub's response for the video ${awemeId} has no play URL`,
    );
  }
  const videoUrl = stripDouyinWatermark(watermarkedUrl);

  const tmpPath = await retryTransient(async () =>
    downloadVideo(videoUrl, task.id, deps.videoMaxSizeBytes, log),
  );
  try {
    let assetId: string | undefined;
    let ossUrl: string | undefined;
    let size: number;
    if (deps.oss) {
      const key = `videos/${awemeId}.mp4`;
      const stat = await fs.promises.stat(tmpPath);
      ossUrl = await deps.oss.upload(tmpPath, key);
      size = stat.size;
      log(`Uploaded the video to Qiniu as ${ossUrl} (${size} bytes)`);
    } else {
      const uploaded = await deps.karakeep.uploadAsset(
        tmpPath,
        `${awemeId}.mp4`,
        "video/mp4",
      );
      assetId = uploaded.assetId;
      size = uploaded.size;
      log(`Uploaded the video as the asset ${assetId} (${size} bytes)`);
    }

    // The browserless crawl only gets Douyin's anti-bot page, so the real
    // title and cover come from TikHub's metadata instead. A failure here
    // shouldn't lose the video.
    try {
      await updateBookmarkMetadata(deps, task, awemeDetail, log);
    } catch (error) {
      log(
        `Failed to update the bookmark's title or cover: ${error instanceof Error ? error.message : error}`,
      );
    }

    let transcript: Awaited<ReturnType<typeof transcribeFile>> | undefined;
    if (deps.asrConfig) {
      try {
        transcript = await transcribeFile(tmpPath, deps.asrConfig);
        log(
          `Transcribed the video (${transcript.text.length} chars, ${transcript.segments.length} segments)`,
        );
      } catch (error) {
        if (error instanceof AsrError) {
          log(
            `ASR failed, reporting the video without a transcript: ${error.message}`,
          );
        } else {
          throw error;
        }
      }
    }

    const durationMs = awemeDetail.video?.duration;
    await deps.karakeep.completeTask(task.id, {
      assetId,
      ossUrl,
      sizeBytes: size,
      durationSecs:
        Math.round(
          transcript?.durationSecs ??
            (typeof durationMs === "number" && durationMs > 0
              ? durationMs / 1000
              : 0),
        ) || undefined,
      transcript: transcript
        ? {
            provider: transcript.provider,
            language: transcript.language ?? undefined,
            text: transcript.text,
            segments: transcript.segments,
            durationSecs:
              transcript.durationSecs != null
                ? Math.round(transcript.durationSecs)
                : undefined,
          }
        : undefined,
    });
    log(`Reported the task ${task.id} as completed`);
  } finally {
    await fs.promises.rm(tmpPath, { force: true });
  }
}

/** The CDN connections occasionally fail with transient network errors
 * (ECONNRESET and friends); retry a couple of times before giving up. */
const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_RETRY_DELAY_MS = 10_000;

async function retryTransient<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < DOWNLOAD_ATTEMPTS) {
        await new Promise((resolve) =>
          setTimeout(resolve, DOWNLOAD_RETRY_DELAY_MS),
        );
      }
    }
  }
  throw lastError;
}

/**
 * Updates the bookmark's title and banner image from TikHub's metadata
 * (the bookmark's own crawl only got Douyin's anti-bot page). Covers are
 * uploaded as assets and attached with the "bannerImage" type.
 */
async function updateBookmarkMetadata(
  deps: AgentDeps,
  task: VideoTask,
  awemeDetail: AwemeDetail | undefined,
  log: (message: string) => void,
): Promise<void> {
  const desc = awemeDetail?.desc?.trim();
  if (desc) {
    await deps.karakeep.updateBookmark(task.bookmarkId, {
      title: desc.slice(0, 1000),
    });
    log("Updated the bookmark's title from TikHub metadata");
  }

  const coverUrl =
    awemeDetail?.video?.cover?.url_list?.[0] ??
    awemeDetail?.video?.origin_cover?.url_list?.[0];
  if (!coverUrl) {
    return;
  }
  const coverPath = await downloadFile(
    coverUrl,
    task.id,
    "https://www.douyin.com/",
  );
  try {
    const { assetId } = await deps.karakeep.uploadAsset(
      coverPath,
      `${task.id}-cover.jpeg`,
      "image/jpeg",
    );
    // At most one banner per bookmark: drop the old one (e.g. the anti-bot
    // page's placeholder the crawler stored) before attaching the cover.
    const current = await deps.karakeep.getBookmark(task.bookmarkId);
    const oldBanner =
      current.content?.type === "link" ? current.content.imageAssetId : null;
    if (oldBanner && oldBanner !== assetId) {
      await deps.karakeep.detachAsset(task.bookmarkId, oldBanner);
      log(`Detached the old banner asset ${oldBanner}`);
    }
    await deps.karakeep.attachAsset(task.bookmarkId, assetId, "bannerImage");
    log(`Attached the cover as the banner asset ${assetId}`);
  } finally {
    await fs.promises.rm(coverPath, { force: true });
  }
}

/** Generic single-file download with Douyin's browser headers. */
async function downloadFile(
  url: string,
  name: string,
  referer: string,
): Promise<string> {
  const response = await fetch(url, {
    headers: { "User-Agent": DOUYIN_USER_AGENT, Referer: referer },
  });
  if (!response.ok || !response.body) {
    throw new Error(
      `The download of ${name} responded with ${response.status}`,
    );
  }
  const ext = path.extname(new URL(response.url).pathname) || ".bin";
  const tmpPath = path.join(os.tmpdir(), `karakeep-agent-${name}${ext}`);
  await fs.promises.writeFile(
    tmpPath,
    Buffer.from(await response.arrayBuffer()),
  );
  return tmpPath;
}

/** Downloads the video into the tmp folder, streaming it to disk. */
export async function downloadVideo(
  videoUrl: string,
  taskId: string,
  maxSizeBytes: number,
  log: (message: string) => void,
): Promise<string> {
  const response = await fetch(videoUrl, {
    headers: {
      "User-Agent": DOUYIN_USER_AGENT,
      Referer: "https://www.douyin.com/",
    },
  });
  if (!response.ok || !response.body) {
    throw new Error(
      `The Douyin play URL responded with status ${response.status}`,
    );
  }

  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (maxSizeBytes > 0 && contentLength > maxSizeBytes) {
    await response.body.cancel();
    throw new Error(
      `The video is ${(contentLength / 1024 / 1024).toFixed(1)}MB, over the ${(maxSizeBytes / 1024 / 1024).toFixed(0)}MB download limit`,
    );
  }

  const tmpPath = path.join(os.tmpdir(), `karakeep-video-agent-${taskId}.mp4`);
  log(`Downloading the video to ${tmpPath}`);
  await fs.promises.writeFile(
    tmpPath,
    Buffer.from(await response.arrayBuffer()),
  );
  return tmpPath;
}
