import { z } from "zod";

export const VIDEO_TASK_STATUSES = [
  "pending",
  "running",
  "completed",
  "failed",
] as const;

export const zVideoTaskStatusSchema = z.enum(VIDEO_TASK_STATUSES);
export type ZVideoTaskStatus = z.infer<typeof zVideoTaskStatusSchema>;

/** A video download task as exposed by the API. */
export const zVideoTaskSchema = z.object({
  id: z.string(),
  bookmarkId: z.string(),
  url: z.string(),
  awemeId: z.string().nullable(),
  status: zVideoTaskStatusSchema,
  agentId: z.string().nullable(),
  error: z.string().nullable(),
  ossUrl: z.string().nullable(),
  assetId: z.string().nullable(),
  /** The video file kept on the agent's own machine, when it saves locally. */
  localPath: z.string().nullable(),
  /** The douyin CDN play URL the agent downloaded from. */
  cdnUrl: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  durationSecs: z.number().nullable(),
  createdAt: z.date(),
  claimedAt: z.date().nullable(),
  completedAt: z.date().nullable(),
});
export type ZVideoTask = z.infer<typeof zVideoTaskSchema>;

/** Creates a download task for an existing link bookmark. */
export const zCreateVideoTaskSchema = z.object({
  bookmarkId: z.string(),
  /** Douyin's numeric aweme id, when the caller already resolved it. */
  awemeId: z.string().optional(),
});
export type ZCreateVideoTask = z.infer<typeof zCreateVideoTaskSchema>;

/** One segment of a transcript, in seconds from the start of the video. */
export const zTranscriptSegmentSchema = z.object({
  start: z.number(),
  end: z.number(),
  text: z.string(),
});
export type ZTranscriptSegment = z.infer<typeof zTranscriptSegmentSchema>;

/** The transcript (文稿) of a bookmark's video, as reported by an agent. */
export const zTranscriptSchema = z.object({
  /** The transcription backend the agent used, e.g. "whisper". */
  provider: z.string().optional(),
  language: z.string().optional(),
  text: z.string().min(1),
  segments: z.array(zTranscriptSegmentSchema).optional(),
  durationSecs: z.number().min(0).optional(),
});
export type ZTranscript = z.infer<typeof zTranscriptSchema>;

/** What an agent reports back when it completed a video download task. */
export const zVideoTaskResultSchema = z
  .object({
    /** The video's address in the agent's object storage (OSS). */
    ossUrl: z.string().url().optional(),
    /** An asset uploaded through `POST /api/v1/assets` to attach to the bookmark. */
    assetId: z.string().optional(),
    /** The video file kept on the agent's own machine (local storage mode). */
    localPath: z.string().min(1).optional(),
    /** The douyin CDN play URL the agent resolved and downloaded from. */
    cdnUrl: z.string().url().optional(),
    sizeBytes: z.number().int().min(0).optional(),
    durationSecs: z.number().int().min(0).optional(),
    transcript: zTranscriptSchema.optional(),
  })
  .refine(
    (result) =>
      result.ossUrl || result.assetId || result.localPath || result.cdnUrl,
    {
      message: "One of ossUrl, assetId, localPath or cdnUrl has to be provided",
    },
  );
export type ZVideoTaskResult = z.infer<typeof zVideoTaskResultSchema>;
