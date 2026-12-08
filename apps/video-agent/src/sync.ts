// The favorites ("v10 收藏") sync loop: periodically pulls the user's Douyin
// favorites through TikHub (with the user's own web cookie) and creates a
// link bookmark in karakeep for every new one. Karakeep's crawler then picks
// them up and creates a video download task, which the agent claims in its
// worker loop. The pagination cursor is persisted in DATA_DIR so that a run
// only has to fetch what's new.

import * as fs from "fs";
import * as path from "path";

import type { KarakeepApi } from "./karakeep";
import { parseCollectionCursor, parseCollectionResponse } from "./douyin";
import type { TikHubClient } from "./tikhub";

export interface SyncConfig {
  cookie: string;
  pageSize: number;
  maxItemsPerRun: number;
}

interface SyncState {
  cursor: number;
}

function statePath(dataDir: string): string {
  return path.join(dataDir, "collection-cursor.json");
}

export function readCursor(dataDir: string): number {
  try {
    const state = JSON.parse(
      fs.readFileSync(statePath(dataDir), "utf-8"),
    ) as SyncState;
    return typeof state.cursor === "number" ? state.cursor : 0;
  } catch {
    return 0;
  }
}

export function writeCursor(dataDir: string, cursor: number): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    statePath(dataDir),
    JSON.stringify({ cursor } satisfies SyncState),
  );
}

/**
 * Fetches favorites until either the pagination ends or maxItemsPerRun
 * bookmarks have been created, then persists the cursor. Returns how many
 * new bookmarks were created.
 */
export async function syncFavoritesOnce(
  deps: {
    karakeep: KarakeepApi;
    tikhub: TikHubClient;
    log: (message: string) => void;
  },
  config: SyncConfig,
  dataDir: string,
): Promise<number> {
  const log = deps.log;
  let cursor = readCursor(dataDir);
  let created = 0;

  for (let page = 0; created < config.maxItemsPerRun; page++) {
    log(`Fetching the Douyin favorites page ${page} (cursor ${cursor})`);
    const data = await deps.tikhub.post<{
      aweme_list?: unknown;
      cursor?: unknown;
      has_more?: unknown;
    }>("/api/v1/douyin/web/fetch_user_collection_videos", {
      cookie: config.cookie,
      max_cursor: cursor,
      counts: config.pageSize,
    });

    const items = parseCollectionResponse(data);
    for (const item of items) {
      if (created >= config.maxItemsPerRun) {
        break;
      }
      await deps.karakeep.createLinkBookmark(item.url);
      created += 1;
      log(`Bookmarked the favorite ${item.awemeId}: ${item.desc ?? item.url}`);
    }

    const { cursor: nextCursor, hasMore } = parseCollectionCursor(data);
    // Persist the cursor after every page so that an interrupted run doesn't
    // re-bookmark the same items (karakeep dedups by URL anyway).
    cursor = nextCursor;
    writeCursor(dataDir, cursor);
    if (!hasMore) {
      break;
    }
  }

  log(`Favorites sync finished: ${created} new bookmarks`);
  return created;
}
