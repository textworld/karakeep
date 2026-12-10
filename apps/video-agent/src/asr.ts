// ASR via an OpenAI-compatible /audio/transcriptions endpoint (whisper and
// its many compatible servers). The provider mirrors what douyin_collect's
// OpenAIWhisperProvider does: upload the media file, ask for verbose_json so
// that the per-segment timestamps come back as well.

import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export interface Transcript {
  provider: string;
  language: string | null;
  text: string;
  segments: { start: number; end: number; text: string }[];
  durationSecs: number | null;
}

export interface OpenAiAsrConfig {
  kind: "openai";
  apiKey: string;
  baseUrl: string;
  model: string;
  language?: string;
}

/** The local Qwen3-ASR CLI (transcribe.py of the qwen3-asr checkout). */
export interface QwenAsrConfig {
  kind: "qwen";
  /** Path to the repo checkout (or to transcribe.py directly). */
  scriptPath: string;
  /** Path to the venv's python.exe. Defaults to <scriptPath>/.venv/Scripts/python.exe. */
  pythonPath?: string;
  modelDir?: string;
  device?: string;
  language?: string;
}

export type AsrConfig = OpenAiAsrConfig | QwenAsrConfig;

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
  if (config.kind === "qwen") {
    return transcribeWithQwen(filePath, config);
  }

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

/**
 * Transcribes with the local Qwen3-ASR CLI (transcribe.py). It accepts video
 * files directly (mp4/webm/mkv/...), writes <stem>.json into outDir with
 * { language, text, duration_sec } and returns it as a Transcript. No word
 * level timestamps, so segments stay empty.
 */
async function transcribeWithQwen(
  filePath: string,
  config: QwenAsrConfig,
): Promise<Transcript> {
  const script = config.scriptPath.toLowerCase().endsWith(".py")
    ? config.scriptPath
    : path.join(config.scriptPath, "transcribe.py");
  const python =
    config.pythonPath ??
    path.join(path.dirname(script), ".venv", "Scripts", "python.exe");

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-asr-"));
  try {
    const args = [
      script,
      filePath,
      "--json",
      "--out-dir",
      outDir,
      "--quiet",
      ...(config.modelDir ? ["--model", config.modelDir] : []),
      ...(config.device ? ["--device", config.device] : []),
      ...(config.language ? ["--language", config.language] : []),
    ];
    await execFileAsync(python, args, {
      timeout: 20 * 60_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });

    const jsonPath = path.join(
      outDir,
      `${path.basename(filePath, path.extname(filePath))}.json`,
    );
    let body: { language?: string; text?: string; duration_sec?: number };
    try {
      body = JSON.parse(await fs.promises.readFile(jsonPath, "utf8"));
    } catch {
      throw new AsrError("The Qwen3-ASR CLI didn't produce a result json");
    }
    if (typeof body.text !== "string" || body.text.trim().length === 0) {
      throw new AsrError("The Qwen3-ASR CLI returned no transcript text");
    }

    return {
      provider: `qwen3-asr${config.modelDir ? ` (${path.basename(config.modelDir)})` : ""}`,
      language: body.language ?? config.language ?? null,
      text: body.text,
      segments: [],
      durationSecs:
        typeof body.duration_sec === "number" && body.duration_sec > 0
          ? body.duration_sec
          : null,
    };
  } finally {
    await fs.promises.rm(outDir, { recursive: true, force: true });
  }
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
