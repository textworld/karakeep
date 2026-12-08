// ASR via an OpenAI-compatible /audio/transcriptions endpoint (whisper and
// its many compatible servers). The provider mirrors what douyin_collect's
// OpenAIWhisperProvider does: upload the media file, ask for verbose_json so
// that the per-segment timestamps come back as well.

import * as fs from "fs";
import * as path from "path";

export interface Transcript {
  provider: string;
  language: string | null;
  text: string;
  segments: { start: number; end: number; text: string }[];
  durationSecs: number | null;
}

export interface AsrConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  language?: string;
}

export class AsrError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "AsrError";
  }
}

export async function transcribeFile(
  filePath: string,
  config: AsrConfig,
  signal?: AbortSignal,
): Promise<Transcript> {
  const data = await fs.promises.readFile(filePath);
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(data)], {
      type: contentTypeForExtension(filePath),
    }),
    path.basename(filePath),
  );
  form.append("model", config.model);
  form.append("response_format", "verbose_json");
  if (config.language) {
    form.append("language", config.language);
  }

  const response = await fetch(
    `${config.baseUrl.replace(/\/$/, "")}/audio/transcriptions`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}` },
      body: form,
      signal: signal
        ? AbortSignal.any([AbortSignal.timeout(10 * 60_000), signal])
        : AbortSignal.timeout(10 * 60_000),
    },
  );

  const raw = await response.text();
  if (!response.ok) {
    throw new AsrError(
      `The ASR endpoint returned status ${response.status}: ${raw.slice(0, 500)}`,
      response.status,
    );
  }

  let body: {
    text?: string;
    language?: string;
    duration?: number;
    segments?: { start?: number; end?: number; text?: string }[];
  };
  try {
    body = JSON.parse(raw);
  } catch {
    throw new AsrError("The ASR endpoint returned a non-JSON response");
  }
  if (typeof body.text !== "string") {
    throw new AsrError("The ASR endpoint returned no transcript text");
  }

  const segments = (body.segments ?? [])
    .filter(
      (segment) =>
        typeof segment?.start === "number" && typeof segment?.text === "string",
    )
    .map((segment) => ({
      start: segment.start ?? 0,
      end: typeof segment.end === "number" ? segment.end : (segment.start ?? 0),
      text: segment.text ?? "",
    }));

  return {
    provider: config.model,
    language: body.language ?? config.language ?? null,
    text: body.text,
    segments,
    durationSecs: typeof body.duration === "number" ? body.duration : null,
  };
}

function contentTypeForExtension(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".mp4":
      return "video/mp4";
    case ".m4a":
      return "audio/mp4";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".webm":
      return "audio/webm";
    default:
      return "application/octet-stream";
  }
}
