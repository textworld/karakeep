import { z } from "zod";

import type { QiniuConfig } from "./oss";

export type { QiniuConfig } from "./oss";

export const configSchema = z.object({
  // Karakeep API
  KARAKEEP_API_ADDR: z.string().url(),
  KARAKEEP_API_KEY: z.string().min(1),

  // TikHub (Douyin)
  TIKHUB_API_KEY: z.string().optional(),
  TIKHUB_BASE_URL: z.string().url().default("https://api.tikhub.io"),
  TIKHUB_TIMEOUT_SEC: z.coerce.number().default(60),

  // Task worker
  TASK_POLL_INTERVAL_SEC: z.coerce.number().default(15),
  AGENT_ID: z.string().default(`${process.pid}`),

  // ASR (OpenAI-compatible /audio/transcriptions endpoint, e.g. whisper).
  // When OPENAI_API_KEY isn't set, videos are reported without a transcript.
  // Local Qwen3-ASR (QWEN_ASR_SCRIPT) takes precedence over the endpoint.
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  ASR_MODEL: z.string().default("whisper-1"),
  ASR_LANGUAGE: z.string().optional(),

  // Local Qwen3-ASR: path to the checkout (or its transcribe.py).
  QWEN_ASR_SCRIPT: z.string().optional(),
  QWEN_ASR_PYTHON: z.string().optional(),
  QWEN_ASR_MODEL_DIR: z.string().optional(),
  QWEN_ASR_DEVICE: z.string().optional(),
  // Wav chunk length in seconds (KV-cache friendly for shared GPUs).
  QWEN_ASR_CHUNK_SEC: z.coerce.number().int().positive().default(120),
  // --max-new-tokens for the CLI. The CLI's own default of 512 truncates the
  // transcript of every chunk.
  QWEN_ASR_MAX_NEW_TOKENS: z.coerce.number().int().positive().default(4096),

  // Qiniu Cloud (七牛云) Kodo. When fully configured, videos are uploaded to
  // the bucket and reported as an ossUrl instead of a karakeep asset.
  QINIU_ACCESS_KEY: z.string().optional(),
  QINIU_SECRET_KEY: z.string().optional(),
  QINIU_BUCKET: z.string().optional(),
  // z0 (华东浙江), z1, z2, na0, as0, cn-east-2.
  QINIU_REGION: z.string().default("z0"),
  // The bucket's bound (or 30-day test) domain, e.g. https://cdn.example.com.
  QINIU_URL_BASE: z.string().optional(),

  // The douyin_collect local database. When set, an aweme already collected
  // there is resolved from the local data (metadata, transcript, video
  // file) instead of TikHub. The stored S3 credentials can be overridden
  // (e.g. after a key rotation) and the recorded keys can carry a prefix.
  DOUYIN_COLLECT_DB: z.string().optional(),
  DOUYIN_COLLECT_S3_ACCESS_KEY: z.string().optional(),
  DOUYIN_COLLECT_S3_SECRET_KEY: z.string().optional(),
  DOUYIN_COLLECT_S3_KEY_PREFIX: z.string().optional(),

  // Local storage mode: when set, videos are kept on this machine under
  // this directory (instead of Qiniu/karakeep assets) and a url -> file
  // mapping is recorded in <DATA_DIR>/local-videos.db. Takes priority over
  // the Qiniu configuration.
  VIDEO_SAVE_DIR: z.string().optional(),

  // Where the agent keeps its cursor file and temporary downloads.
  DATA_DIR: z.string().default("~/.local/share/karakeep-video-agent"),
  VIDEO_MAX_SIZE_MB: z.coerce.number().default(0),
});

export type Config = z.infer<typeof configSchema>;

/** The Qiniu config, or null when the credentials aren't configured. */
export function qiniuConfig(config: Config): QiniuConfig | null {
  const parts = [
    config.QINIU_ACCESS_KEY,
    config.QINIU_SECRET_KEY,
    config.QINIU_BUCKET,
    config.QINIU_URL_BASE,
  ];
  if (parts.every((part) => part === undefined)) {
    return null;
  }
  if (parts.some((part) => !part)) {
    throw new Error(
      "Qiniu is partially configured: QINIU_ACCESS_KEY, QINIU_SECRET_KEY, QINIU_BUCKET and QINIU_URL_BASE are all required together (QINIU_REGION defaults to z0)",
    );
  }
  return {
    accessKey: config.QINIU_ACCESS_KEY!,
    secretKey: config.QINIU_SECRET_KEY!,
    bucket: config.QINIU_BUCKET!,
    region: config.QINIU_REGION,
    urlBase: config.QINIU_URL_BASE!,
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid video agent configuration: ${issues}`);
  }
  return parsed.data;
}
