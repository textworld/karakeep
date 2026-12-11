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
 *
 * The CLI feeds up to 1200s of audio to the model in one chunk, which OOMs
 * on a 12GB GPU shared with the desktop for long media, and libsndfile can't
 * read mp4/webm at all. Media is therefore always converted to 16kHz mono
 * wav segments of QWEN_CHUNK_SEC with ffmpeg, and all segments are
 * transcribed in one CLI run (the model loads only once).
 */
const QWEN_CHUNK_SEC = 300;
const QWEN_TIMEOUT_MS = 20 * 60_000;

async function transcribeWithQwen(
  filePath: string,
  config: QwenAsrConfig,
): Promise<Transcript> {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-asr-"));
  try {
    const durationSecs = await mediaDurationSec(filePath);
    const chunks = await convertToWavChunks(filePath, outDir);
    const results = await runQwenCli(chunks, outDir, config);
    return {
      provider: `qwen3-asr${config.modelDir ? ` (${path.basename(config.modelDir)})` : ""}`,
      language:
        results.find((r) => r.language)?.language ?? config.language ?? null,
      text: results.map((r) => r.text).join("\n"),
      segments: [],
      durationSecs:
        results.reduce((sum, r) => sum + (r.durationSecs ?? 0), 0) ||
        durationSecs,
    };
  } finally {
    await fs.promises.rm(outDir, { recursive: true, force: true });
  }
}

/** Runs the CLI once over all files and reads back a result json per file. */
async function runQwenCli(
  files: string[],
  outDir: string,
  config: QwenAsrConfig,
): Promise<{ text: string; language?: string; durationSecs?: number }[]> {
  const script = config.scriptPath.toLowerCase().endsWith(".py")
    ? config.scriptPath
    : path.join(config.scriptPath, "transcribe.py");
  const python =
    config.pythonPath ??
    path.join(path.dirname(script), ".venv", "Scripts", "python.exe");

  const args = [
    script,
    ...files,
    "--json",
    "--out-dir",
    outDir,
    "--quiet",
    ...(config.modelDir ? ["--model", config.modelDir] : []),
    ...(config.device ? ["--device", config.device] : []),
    ...(config.language ? ["--language", config.language] : []),
  ];
  let stderr = "";
  try {
    ({ stderr } = await execFileAsync(python, args, {
      timeout: QWEN_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        PYTORCH_CUDA_ALLOC_CONF: "expandable_segments:True",
      },
    }));
  } catch (error) {
    stderr =
      error instanceof Error && "stderr" in error
        ? String((error as { stderr?: string }).stderr ?? "")
        : "";
    throw new AsrError(
      `The Qwen3-ASR CLI exited with an error: ${stderr.slice(-500) || error}`,
    );
  }

  const results: { text: string; language?: string; durationSecs?: number }[] =
    [];
  for (const file of files) {
    const jsonPath = path.join(
      outDir,
      `${path.basename(file, path.extname(file))}.json`,
    );
    let body: { language?: string; text?: string; duration_sec?: number };
    try {
      body = JSON.parse(await fs.promises.readFile(jsonPath, "utf8"));
    } catch {
      // The CLI prints per-file failures to stderr but still exits 0.
      throw new AsrError(
        `The Qwen3-ASR CLI didn't produce a result json for ${path.basename(file)}: ${stderr.slice(-500) || "no CLI error output"}`,
      );
    }
    if (typeof body.text !== "string" || body.text.trim().length === 0) {
      throw new AsrError(
        `The Qwen3-ASR CLI returned no transcript text for ${path.basename(file)}: ${stderr.slice(-500) || "no CLI error output"}`,
      );
    }
    results.push({
      text: body.text,
      language: body.language,
      durationSecs:
        typeof body.duration_sec === "number" && body.duration_sec > 0
          ? body.duration_sec
          : undefined,
    });
  }
  return results;
}

/** Media duration in seconds via ffprobe, or null when it can't be probed. */
async function mediaDurationSec(filePath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        filePath,
      ],
      { timeout: 60_000, windowsHide: true },
    );
    const duration = Number(stdout.trim());
    return Number.isFinite(duration) && duration > 0 ? duration : null;
  } catch {
    return null;
  }
}

/** Converts media into QWEN_CHUNK_SEC 16kHz mono wav segments (libsndfile
 * can't read mp4/webm, and the model OOMs on long single chunks). */
async function convertToWavChunks(
  filePath: string,
  outDir: string,
): Promise<string[]> {
  await execFileAsync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      filePath,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-f",
      "segment",
      "-segment_time",
      String(QWEN_CHUNK_SEC),
      "-segment_start_number",
      "1",
      path.join(outDir, "chunk_%03d.wav"),
    ],
    { timeout: 10 * 60_000, windowsHide: true },
  );
  const entries = await fs.promises.readdir(outDir);
  const chunks = entries
    .filter((entry) => /^chunk_\d+\.wav$/.test(entry))
    .sort();
  if (chunks.length === 0) {
    throw new AsrError("Failed to convert the media into wav chunks");
  }
  return chunks.map((chunk) => path.join(outDir, chunk));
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
