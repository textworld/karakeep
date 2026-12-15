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
import {
  lookupAwemeCollectRecord,
  getCollectS3Config,
  s3PresignedGetUrl,
} from "./douyindb";
import type { DouyinCollectRecord } from "./douyindb";
import { KarakeepApi } from "./karakeep";
import type { QiniuOss } from "./oss";
import { LocalVideoStore } from "./localStore";

interface AgentDeps {
  karakeep: KarakeepApi;
  tikhub: TikHubClient;
  asrConfig: AsrConfig | null;
  videoMaxSizeBytes: number;
  /** When set, videos go to the bucket and are reported as an ossUrl. */
  oss: QiniuOss | null;
  /** When set, videos are kept on this machine and mapped by url. */
  localSave: LocalVideoStore | null;
  /** The douyin_collect local database, when configured. */
  collectDbPath: string | null;
  /** Overrides for the douyin_collect bucket credentials and key prefix. */
  collectS3Overrides?: {
    accessKey?: string;
    secretKey?: string;
    keyPrefix?: string;
  };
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

  if (deps.collectDbPath) {
    const record = lookupAwemeCollectRecord(deps.collectDbPath, awemeId);
    if (record) {
      await processCollectedTask(task, awemeId, record, deps, log);
      return;
    }
    log(
      `The aweme id ${awemeId} isn't in the douyin_collect database, falling back to TikHub`,
    );
  }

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
    const delivered = await deliverVideo(
      deps,
      tmpPath,
      awemeId,
      task.url,
      typeof awemeDetail.video?.duration === "number" &&
        awemeDetail.video.duration > 0
        ? Math.round(awemeDetail.video.duration / 1000)
        : null,
      log,
    );
    const assetId = delivered.assetId;
    const ossUrl = delivered.ossUrl;
    const localPath = delivered.localPath;
    const size = delivered.size;
    // In local storage mode the file was moved into the save directory.
    const videoFile = localPath ?? tmpPath;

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
        transcript = await transcribeFile(videoFile, deps.asrConfig);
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
    // Music-only videos come back with an empty text, which the server
    // rejects; report them without a transcript instead.
    if (transcript && transcript.text.trim().length === 0) {
      log("The ASR returned no text (probably music only), dropping it");
      transcript = undefined;
    }

    const durationMs = awemeDetail.video?.duration;
    await deps.karakeep.completeTask(task.id, {
      assetId,
      ossUrl,
      localPath,
      cdnUrl: videoUrl,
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
      if (error instanceof CollectVideoUnavailable) {
        // Deterministic: no point retrying.
        throw error;
      }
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
 * Delivers the downloaded video: saved locally (with the url -> file
 * mapping recorded), uploaded to Qiniu, or uploaded as a karakeep asset.
 * Returns where the video ended up plus its size.
 */
async function deliverVideo(
  deps: AgentDeps,
  tmpPath: string,
  awemeId: string,
  url: string,
  durationSecs: number | null,
  log: (message: string) => void,
  opts?: { copy?: boolean },
): Promise<{
  assetId?: string;
  ossUrl?: string;
  localPath?: string;
  size: number;
}> {
  const stat = await fs.promises.stat(tmpPath);
  if (deps.localSave) {
    const localPath = await deps.localSave.save(
      tmpPath,
      url,
      awemeId,
      stat.size,
      durationSecs,
      opts,
    );
    log(`Saved the video locally as ${localPath} (${stat.size} bytes)`);
    return { localPath, size: stat.size };
  }
  if (deps.oss) {
    const key = `videos/${awemeId}.mp4`;
    const ossUrl = await deps.oss.upload(tmpPath, key);
    log(`Uploaded the video to Qiniu as ${ossUrl} (${stat.size} bytes)`);
    return { ossUrl, size: stat.size };
  }
  const uploaded = await deps.karakeep.uploadAsset(
    tmpPath,
    `${awemeId}.mp4`,
    "video/mp4",
  );
  log(
    `Uploaded the video as the asset ${uploaded.assetId} (${uploaded.size} bytes)`,
  );
  return { assetId: uploaded.assetId, size: uploaded.size };
}

/**
 * The collected object can't be fetched (missing from the bucket, dead
 * credentials, ...) — the agent should fall back to TikHub for the video.
 */
class CollectVideoUnavailable extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "CollectVideoUnavailable";
  }
}

/**
 * Fast path: the aweme was already collected by douyin_collect, so its
 * metadata and transcript come from the local database (no fresh ASR). The
 * video is re-used from a kept local file or fetched from the collection's
 * bucket; when the collection no longer has the file, the video itself is
 * fetched through TikHub instead and only the transcript is reused.
 */
async function processCollectedTask(
  task: VideoTask,
  awemeId: string,
  record: DouyinCollectRecord,
  deps: AgentDeps,
  log: (message: string) => void,
): Promise<void> {
  let tmpPath: string | null = record.localPath;
  if (tmpPath) {
    log(`Reusing the local file ${tmpPath}`);
  } else if (record.ossKey) {
    try {
      tmpPath = await downloadCollectVideo(deps, record.ossKey, task.id, log);
    } catch (error) {
      if (error instanceof CollectVideoUnavailable) {
        log(
          `The collected object ${record.ossKey} is unavailable (${error.status ?? "error"}), falling back to TikHub for the video`,
        );
      } else {
        throw error;
      }
    }
  }

  let awemeDetail: AwemeDetail | undefined;
  let cdnUrl: string | undefined;
  if (!tmpPath) {
    const detail = await deps.tikhub.get<{
      aweme_detail?: AwemeDetail;
    }>("/api/v1/douyin/web/fetch_one_video", { aweme_id: awemeId });
    awemeDetail = detail?.aweme_detail;
    const watermarkedUrl = awemeDetail ? findPlayUrl(awemeDetail) : null;
    if (!watermarkedUrl) {
      throw new Error(
        `The video ${awemeId} isn't in the douyin_collect data anymore and TikHub returned no play URL`,
      );
    }
    cdnUrl = stripDouyinWatermark(watermarkedUrl);
    tmpPath = await retryTransient(async () =>
      downloadVideo(cdnUrl!, task.id, deps.videoMaxSizeBytes, log),
    );
  }

  try {
    if (awemeDetail) {
      // The TikHub fallback also carries the real cover.
      await updateBookmarkMetadata(deps, task, awemeDetail, log);
    } else {
      const title = record.description?.trim() || record.title?.trim() || "";
      if (title) {
        await deps.karakeep.updateBookmark(task.bookmarkId, {
          title: title.slice(0, 1000),
        });
        log("Updated the bookmark's title from the douyin_collect database");
      }
    }

    const delivered = await deliverVideo(
      deps,
      tmpPath,
      awemeId,
      task.url,
      record.durationSecs,
      log,
      // A kept douyin_collect file belongs to that app: copy, don't move.
      { copy: tmpPath === record.localPath },
    );
    const localPath = delivered.localPath;
    // In local storage mode the file was moved into the save directory.
    const videoFile = localPath ?? tmpPath;

    let transcript: Awaited<ReturnType<typeof transcribeFile>> | undefined;
    if (record.transcript) {
      transcript = {
        provider: `douyin_collect/${record.transcript.provider}`,
        language: record.transcript.language,
        text: record.transcript.text,
        segments: [],
        durationSecs: record.transcript.durationSecs,
      };
      log(
        `Reused the transcript from the douyin_collect database (${transcript.text.length} chars)`,
      );
    } else if (deps.asrConfig) {
      try {
        transcript = await transcribeFile(videoFile, deps.asrConfig);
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
      if (transcript && transcript.text.trim().length === 0) {
        log("The ASR returned no text (probably music only), dropping it");
        transcript = undefined;
      }
    }

    await deps.karakeep.completeTask(task.id, {
      assetId: delivered.assetId,
      ossUrl: delivered.ossUrl,
      localPath: delivered.localPath,
      cdnUrl,
      sizeBytes: delivered.size,
      durationSecs:
        (transcript?.durationSecs != null
          ? Math.round(transcript.durationSecs)
          : record.durationSecs) ?? undefined,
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
    // Only clean up files we downloaded ourselves; a kept douyin_collect
    // local file belongs to that app.
    if (tmpPath !== record.localPath) {
      await fs.promises.rm(tmpPath, { force: true });
    }
  }
}

/**
 * Downloads a video object from the douyin_collect bucket.
 */
async function downloadCollectVideo(
  deps: AgentDeps,
  ossKey: string,
  taskId: string,
  log: (message: string) => void,
): Promise<string> {
  if (!deps.collectDbPath) {
    throw new Error("The douyin_collect database isn't configured");
  }
  const s3 = getCollectS3Config(deps.collectDbPath, deps.collectS3Overrides);
  if (!s3) {
    throw new Error(
      "The douyin_collect database has no enabled S3 bucket to fetch the video from",
    );
  }
  const key = `${s3.keyPrefix}${ossKey}`;
  const url = s3PresignedGetUrl(s3, key, 3600);
  log(`Downloading the collected video ${key}`);
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new CollectVideoUnavailable(
      `The douyin_collect OSS object ${ossKey} responded with ${response.status}`,
      response.status,
    );
  }
  const tmpPath = path.join(os.tmpdir(), `karakeep-collect-${taskId}.mp4`);
  await fs.promises.writeFile(
    tmpPath,
    Buffer.from(await response.arrayBuffer()),
  );
  return tmpPath;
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
