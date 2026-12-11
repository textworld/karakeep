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

interface AgentDeps {
  karakeep: KarakeepApi;
  tikhub: TikHubClient;
  asrConfig: AsrConfig | null;
  videoMaxSizeBytes: number;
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
    aweme_detail?: {
      desc?: string;
      video?: { duration?: number };
    };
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

  const tmpPath = await downloadVideo(
    videoUrl,
    task.id,
    deps.videoMaxSizeBytes,
    log,
  );
  try {
    const { assetId, size } = await deps.karakeep.uploadAsset(
      tmpPath,
      `${awemeId}.mp4`,
      "video/mp4",
    );
    log(`Uploaded the video as the asset ${assetId} (${size} bytes)`);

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
