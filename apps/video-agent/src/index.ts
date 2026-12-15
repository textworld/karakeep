// The Karakeep video agent.
//
// Karakeep doesn't download videos itself: whenever a Douyin link is
// bookmarked (the crawler creates a video download task for it, see the
// /api/v1/videos API). This agent periodically polls the server for the
// pending tasks, and for every claimed task:
//
//   1. Resolves the bookmark's URL to its aweme_id.
//   2. Fetches the video metadata through TikHub and downloads the
//      watermark-free video (playwm -> play).
//   3. Uploads the video as a karakeep asset (attached to the bookmark).
//   4. Transcribes it through an OpenAI-compatible ASR endpoint (optional)
//      and reports the asset id, size, duration and transcript back.
//
// Configure it with the environment variables documented in the README.

import { processTask } from "./agent";
import type { AsrConfig } from "./asr";
import { qiniuConfig, loadConfig } from "./config";
import type { QiniuConfig } from "./config";
import { getCollectS3Config } from "./douyindb";
import { LocalVideoStore } from "./localStore";
import { KarakeepApi } from "./karakeep";
import { TikHubClient } from "./tikhub";
import { QiniuOss } from "./oss";
import * as os from "os";
import * as path from "path";

const config = loadConfig();
const log = (message: string) => console.log(`[video-agent] ${message}`);

const karakeep = new KarakeepApi(
  config.KARAKEEP_API_ADDR,
  config.KARAKEEP_API_KEY,
);

if (!config.TIKHUB_API_KEY) {
  console.error(
    "[video-agent] TIKHUB_API_KEY isn't set: without it the agent can't resolve or download Douyin videos. Exiting.",
  );
  process.exit(1);
}
const tikhub = new TikHubClient(
  config.TIKHUB_API_KEY,
  config.TIKHUB_BASE_URL,
  config.TIKHUB_TIMEOUT_SEC * 1000,
);

const asrConfig: AsrConfig | null = config.QWEN_ASR_SCRIPT
  ? {
      kind: "qwen",
      scriptPath: config.QWEN_ASR_SCRIPT,
      pythonPath: config.QWEN_ASR_PYTHON,
      modelDir: config.QWEN_ASR_MODEL_DIR,
      device: config.QWEN_ASR_DEVICE,
      language: config.ASR_LANGUAGE,
      chunkSec: config.QWEN_ASR_CHUNK_SEC,
      maxNewTokens: config.QWEN_ASR_MAX_NEW_TOKENS,
    }
  : config.OPENAI_API_KEY
    ? {
        kind: "openai",
        apiKey: config.OPENAI_API_KEY,
        baseUrl: config.OPENAI_BASE_URL,
        model: config.ASR_MODEL,
        language: config.ASR_LANGUAGE,
      }
    : null;
if (!asrConfig) {
  log(
    "Neither QWEN_ASR_SCRIPT nor OPENAI_API_KEY is set: videos will be reported without a transcript",
  );
}

// Local storage mode takes priority over the Qiniu configuration.
let localSave: LocalVideoStore | null = null;
let qiniu: QiniuOss | null = null;
try {
  if (config.VIDEO_SAVE_DIR) {
    const saveDir = config.VIDEO_SAVE_DIR.replace(
      /^~(?=$|[/\\])/,
      os.homedir(),
    );
    const mappingsDb = path.join(
      config.DATA_DIR.replace(/^~(?=$|[/\\])/, os.homedir()),
      "local-videos.db",
    );
    localSave = new LocalVideoStore(saveDir, mappingsDb);
    log(
      `Videos will be saved locally under ${saveDir} (mapping: ${mappingsDb})`,
    );
    if (config.QINIU_ACCESS_KEY) {
      log("QINIU_* is also configured but ignored in local storage mode");
    }
  } else {
    const qiniuCfg: QiniuConfig | null = qiniuConfig(config);
    if (qiniuCfg) {
      qiniu = new QiniuOss(qiniuCfg);
      log(
        `Videos will be uploaded to the Qiniu bucket ${qiniuCfg.bucket} (${qiniuCfg.region})`,
      );
    }
  }
} catch (error) {
  console.error(
    `[video-agent] ${error instanceof Error ? error.message : error}`,
  );
  process.exit(1);
}

if (config.DOUYIN_COLLECT_DB) {
  try {
    const s3 = getCollectS3Config(config.DOUYIN_COLLECT_DB, {
      accessKey: config.DOUYIN_COLLECT_S3_ACCESS_KEY,
      secretKey: config.DOUYIN_COLLECT_S3_SECRET_KEY,
      keyPrefix: config.DOUYIN_COLLECT_S3_KEY_PREFIX,
    });
    log(
      `douyin_collect database enabled${s3 ? `, S3 bucket available (prefix "${s3.keyPrefix}")` : ", no S3 bucket"}`,
    );
  } catch (error) {
    console.error(
      `[video-agent] DOUYIN_COLLECT_DB: ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}

const deps = {
  karakeep,
  tikhub,
  asrConfig,
  videoMaxSizeBytes: config.VIDEO_MAX_SIZE_MB * 1024 * 1024,
  oss: qiniu,
  localSave,
  collectDbPath: config.DOUYIN_COLLECT_DB ?? null,
  collectS3Overrides: {
    accessKey: config.DOUYIN_COLLECT_S3_ACCESS_KEY,
    secretKey: config.DOUYIN_COLLECT_S3_SECRET_KEY,
    keyPrefix: config.DOUYIN_COLLECT_S3_KEY_PREFIX,
  },
};

let stopping = false;
process.on("SIGINT", () => {
  stopping = true;
});
process.on("SIGTERM", () => {
  stopping = true;
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * "fetch failed" alone is useless: the interesting part (ECONNRESET,
 * ETIMEDOUT, certificate errors...) hides in error.cause.
 */
function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause =
    error instanceof Error && error.cause instanceof Error
      ? ` (cause: ${error.cause.message})`
      : "";
  return `${message}${cause}`;
}

async function workerLoop(): Promise<void> {
  log(
    `Worker loop started (polling every ${config.TASK_POLL_INTERVAL_SEC}s, agent id ${config.AGENT_ID})`,
  );
  while (!stopping) {
    let task: Awaited<ReturnType<typeof karakeep.claimTask>>;
    try {
      task = await karakeep.claimTask(config.AGENT_ID);
    } catch (error) {
      log(`Failed to claim a task: ${describeError(error)}`);
      await sleep(config.TASK_POLL_INTERVAL_SEC * 1000);
      continue;
    }
    if (!task) {
      await sleep(config.TASK_POLL_INTERVAL_SEC * 1000);
      continue;
    }

    try {
      await processTask(task, deps, log);
    } catch (error) {
      const message = describeError(error);
      log(`Task ${task.id} failed: ${message}`);
      try {
        await karakeep.failTask(task.id, message.slice(0, 4000));
      } catch (reportError) {
        log(`Failed to report the task as failed: ${reportError}`);
      }
    }
  }
  log("Worker loop stopped");
}

await workerLoop();
