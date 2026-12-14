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
  /** Wav chunk length in seconds. Smaller chunks keep the model's KV cache
   * small on shared GPUs. Defaults to QWEN_CHUNK_SEC. */
  chunkSec?: number;
  /** --max-new-tokens passed to the CLI. transcribe.py's default of 512
   * truncates the transcript of every chunk; 4096 comfortably holds the
   * speech of one chunk. Defaults to QWEN_MAX_NEW_TOKENS. */
  maxNewTokens?: number;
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
 * { language, text, duration_sec } and returns it as a Transcript. The CLI
 * doesn't emit word timestamps, so segments are synthesized from the chunk
 * boundaries instead.
 *
 * Media is always converted to 16kHz mono wav chunks of QWEN_CHUNK_SEC with
 * ffmpeg, and all chunks are transcribed in one CLI run (the model loads
 * only once). The chunking keeps the model's KV cache bounded (the library
 * would otherwise feed up to 1200s of audio in a single inference, which
 * OOMs on a 12GB GPU shared with the desktop) and libsndfile can't read
 * mp4/webm at all. Chunks whose result is missing are retried once in a
 * follow-up CLI run; if any chunk still has no result the whole
 * transcription fails rather than reporting an incomplete transcript.
 */
const QWEN_CHUNK_SEC = 120;
const QWEN_MAX_NEW_TOKENS = 4096;
const QWEN_RETRIES_PER_CHUNK = 1;
/** Base CLI timeout (model loading etc.) plus 2s of compute per audio second
 * (RTF 2.0 covers slow GPUs and CPU devices). */
const QWEN_BASE_TIMEOUT_MS = 5 * 60_000;

interface QwenChunkResult {
  text: string;
  language?: string;
  durationSecs?: number;
}

async function transcribeWithQwen(
  filePath: string,
  config: QwenAsrConfig,
): Promise<Transcript> {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-asr-"));
  try {
    const chunkSec = config.chunkSec ?? QWEN_CHUNK_SEC;
    const durationSecs = await mediaDurationSec(filePath);
    const chunks = await convertToWavChunks(filePath, outDir, chunkSec);
    const results = await runQwenCli(chunks, outDir, config, chunkSec);
    return {
      provider: `qwen3-asr${config.modelDir ? ` (${path.basename(config.modelDir)})` : ""}`,
      language:
        results.find((r) => r.language)?.language ?? config.language ?? null,
      text: results
        .map((r) => r.text.trim())
        .filter(Boolean)
        .join("\n"),
      segments: buildChunkSegments(results, chunkSec, durationSecs),
      durationSecs:
        results.reduce((sum, r) => sum + (r.durationSecs ?? 0), 0) ||
        durationSecs,
    };
  } finally {
    await fs.promises.rm(outDir, { recursive: true, force: true });
  }
}

/**
 * Coarse per-chunk timestamps: chunk i starts where the previous chunk ended
 * (based on the chunks' actual durations). Silent chunks produce no segment.
 */
export function buildChunkSegments(
  results: QwenChunkResult[],
  chunkSec: number,
  totalDurationSecs: number | null,
): { start: number; end: number; text: string }[] {
  const segments: { start: number; end: number; text: string }[] = [];
  let offset = 0;
  for (const [i, result] of results.entries()) {
    const duration =
      result.durationSecs ??
      (i === results.length - 1 && totalDurationSecs != null
        ? totalDurationSecs - offset
        : chunkSec);
    if (result.text.trim().length > 0) {
      segments.push({
        start: Math.round(offset * 100) / 100,
        end: Math.round((offset + duration) * 100) / 100,
        text: result.text.trim(),
      });
    }
    offset += duration;
  }
  return segments;
}

/** Runs the CLI once over all files, retrying chunks that produced no result
 * json once, and reads back a result per file. Empty text (no speech in the
 * chunk, e.g. music) is a valid result. */
async function runQwenCli(
  files: string[],
  outDir: string,
  config: QwenAsrConfig,
  chunkSec: number,
): Promise<QwenChunkResult[]> {
  const script = config.scriptPath.toLowerCase().endsWith(".py")
    ? config.scriptPath
    : path.join(config.scriptPath, "transcribe.py");
  const python =
    config.pythonPath ??
    path.join(path.dirname(script), ".venv", "Scripts", "python.exe");

  let pending = [...files];
  let stderr = "";
  for (let attempt = 0; attempt <= QWEN_RETRIES_PER_CHUNK; attempt++) {
    if (attempt > 0 && pending.length > 0) {
      console.error(
        `[qwen-asr] Retrying ${pending.length} chunk(s) that produced no result`,
      );
    }
    if (pending.length === 0) {
      break;
    }
    stderr = await runQwenOnce(
      pending,
      outDir,
      config,
      script,
      python,
      chunkSec,
    );
    pending = await pendingChunkFiles(pending, outDir);
  }
  if (pending.length > 0) {
    throw new AsrError(
      `The Qwen3-ASR CLI failed for ${pending.length} of ${files.length} chunk(s) (including a retry): ${stderr.slice(-500) || "no CLI error output"}`,
    );
  }

  return Promise.all(
    files.map(async (file) => {
      let body: { language?: string; text?: string; duration_sec?: number };
      try {
        body = JSON.parse(
          await fs.promises.readFile(chunkJsonPath(file, outDir), "utf8"),
        );
      } catch {
        // Unreachable unless the json disappeared between the checks above.
        throw new AsrError(
          `The Qwen3-ASR CLI didn't produce a result json for ${path.basename(file)}`,
        );
      }
      return {
        text: body.text ?? "",
        language: body.language,
        durationSecs:
          typeof body.duration_sec === "number" && body.duration_sec > 0
            ? body.duration_sec
            : undefined,
      };
    }),
  );
}

function chunkJsonPath(file: string, outDir: string): string {
  return path.join(outDir, `${path.basename(file, path.extname(file))}.json`);
}

/** The files that produced no result json yet (transcribe.py skips failures
 * but still exits 0, so the missing jsons are what needs a retry). */
export async function pendingChunkFiles(
  files: string[],
  outDir: string,
): Promise<string[]> {
  const missing: string[] = [];
  for (const file of files) {
    try {
      await fs.promises.access(chunkJsonPath(file, outDir));
    } catch {
      missing.push(file);
    }
  }
  return missing;
}

/** Runs the CLI once over the given files. transcribe.py exits 0 even when
 * individual files fail (it prints per-file failures to stderr and skips
 * them), so missing result jsons are detected by the caller. */
async function runQwenOnce(
  files: string[],
  outDir: string,
  config: QwenAsrConfig,
  script: string,
  python: string,
  chunkSec: number,
): Promise<string> {
  const args = [
    script,
    ...files,
    "--json",
    "--out-dir",
    outDir,
    "--quiet",
    "--max-new-tokens",
    String(config.maxNewTokens ?? QWEN_MAX_NEW_TOKENS),
    ...(config.modelDir ? ["--model", config.modelDir] : []),
    ...(config.device ? ["--device", config.device] : []),
    ...(config.language ? ["--language", config.language] : []),
  ];
  try {
    const { stderr } = await execFileAsync(python, args, {
      timeout: QWEN_BASE_TIMEOUT_MS + 2 * files.length * chunkSec * 1000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        PYTORCH_CUDA_ALLOC_CONF: "expandable_segments:True",
      },
    });
    return stderr;
  } catch (error) {
    const stderr =
      error instanceof Error && "stderr" in error
        ? String((error as { stderr?: string }).stderr ?? "")
        : "";
    throw new AsrError(
      `The Qwen3-ASR CLI exited with an error: ${stderr.slice(-500) || error}`,
    );
  }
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

/** Converts media into chunkSec-long 16kHz mono wav segments (libsndfile
 * can't read mp4/webm, and long single chunks OOM the model). */
async function convertToWavChunks(
  filePath: string,
  outDir: string,
  chunkSec: number,
): Promise<string[]> {
  try {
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
        String(chunkSec),
        "-segment_start_number",
        "1",
        path.join(outDir, "chunk_%03d.wav"),
      ],
      { timeout: 10 * 60_000, windowsHide: true },
    );
  } catch (error) {
    // Media without an audio stream (e.g. douyin image galleries) fails
    // here; report it as an ASR failure so the task still completes.
    throw new AsrError(
      `ffmpeg failed to convert ${path.basename(filePath)}: ${error instanceof Error ? error.message : error}`,
    );
  }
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
