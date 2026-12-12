import { z } from "zod";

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

  // Where the agent keeps its cursor file and temporary downloads.
  DATA_DIR: z.string().default("~/.local/share/karakeep-video-agent"),
  VIDEO_MAX_SIZE_MB: z.coerce.number().default(0),
});

export type Config = z.infer<typeof configSchema>;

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
