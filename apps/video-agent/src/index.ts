// The Karakeep video agent.
//
// Two independent loops:
//
//   - The sync loop (optional, enabled with DOUYIN_COOKIE): periodically
//     pulls the user's Douyin favorites through TikHub and creates a link
//     bookmark in karakeep for every new one. Karakeep's crawler processes
//     the bookmarks and creates video download tasks for them.
//
//   - The worker loop: claims video download tasks from karakeep, downloads
//     the watermark-free video, uploads it as a karakeep asset, transcribes
//     it (ASR, optional) and reports the asset id and the transcript back.
//
// Configure it with the environment variables documented in the README.

import { processTask } from "./agent";
import type { AsrConfig } from "./asr";
import { loadConfig } from "./config";
import { KarakeepApi } from "./karakeep";
import { syncFavoritesOnce } from "./sync";
import { TikHubClient } from "./tikhub";

const config = loadConfig();
const log = (message: string) => console.log(`[video-agent] ${message}`);

const karakeep = new KarakeepApi(
  config.KARAKEEP_API_ADDR,
  config.KARAKEEP_API_KEY,
);

if (!config.TIKHUB_API_KEY) {
  console.error(
    "[video-agent] TIKHUB_API_KEY isn't set: without it the agent can neither sync favorites nor download Douyin videos. Exiting.",
  );
  process.exit(1);
}
const tikhub = new TikHubClient(
  config.TIKHUB_API_KEY,
  config.TIKHUB_BASE_URL,
  config.TIKHUB_TIMEOUT_SEC * 1000,
);

const asrConfig: AsrConfig | null = config.OPENAI_API_KEY
  ? {
      apiKey: config.OPENAI_API_KEY,
      baseUrl: config.OPENAI_BASE_URL,
      model: config.ASR_MODEL,
      language: config.ASR_LANGUAGE,
    }
  : null;
if (!asrConfig) {
  log("OPENAI_API_KEY isn't set: videos will be reported without a transcript");
}

const deps = {
  karakeep,
  tikhub,
  asrConfig,
  videoMaxSizeBytes: config.VIDEO_MAX_SIZE_MB * 1024 * 1024,
  agentId: config.AGENT_ID,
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

async function workerLoop(): Promise<void> {
  log(
    `Worker loop started (polling every ${config.TASK_POLL_INTERVAL_SEC}s, agent id ${config.AGENT_ID})`,
  );
  while (!stopping) {
    let task: Awaited<ReturnType<typeof karakeep.claimTask>>;
    try {
      task = await karakeep.claimTask(config.AGENT_ID);
    } catch (error) {
      log(`Failed to claim a task: ${error}`);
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
      const message = error instanceof Error ? error.message : String(error);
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

async function syncLoop(): Promise<void> {
  if (!config.DOUYIN_COOKIE) {
    log("DOUYIN_COOKIE isn't set: the favorites sync loop is disabled");
    return;
  }
  log(
    `Favorites sync loop started (every ${config.SYNC_INTERVAL_SEC}s, up to ${config.SYNC_MAX_ITEMS_PER_RUN} bookmarks per run)`,
  );
  while (!stopping) {
    try {
      await syncFavoritesOnce(
        { karakeep, tikhub, log },
        {
          cookie: config.DOUYIN_COOKIE,
          pageSize: config.SYNC_PAGE_SIZE,
          maxItemsPerRun: config.SYNC_MAX_ITEMS_PER_RUN,
        },
        config.DATA_DIR,
      );
    } catch (error) {
      log(`Favorites sync failed: ${error}`);
    }
    await sleep(config.SYNC_INTERVAL_SEC * 1000);
  }
  log("Favorites sync loop stopped");
}

await Promise.all([workerLoop(), syncLoop()]);
