// The video download tasks. Karakeep doesn't download videos itself: a task
// is created for a video link (e.g. a Douyin link, after its crawl), an
// external agent claims it through the API, downloads the video and reports
// the result back — either as an asset uploaded through `POST /api/v1/assets`
// or as the object storage (OSS) address of the video, plus optionally its
// transcript (文稿).

import { TRPCError } from "@trpc/server";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import type { DB, KarakeepDBTransaction } from "@karakeep/db";
import serverConfig from "@karakeep/shared/config";
import {
  assets,
  AssetTypes,
  bookmarkLinks,
  bookmarks,
  transcripts,
  videoDownloadTasks,
} from "@karakeep/db/schema";
import { silentDeleteAsset } from "@karakeep/shared-server";
import {
  ZTranscript,
  ZVideoTaskResult,
  ZVideoTaskStatus,
  zVideoTaskSchema,
} from "@karakeep/shared/types/videos";

export type VideoTask = z.infer<typeof zVideoTaskSchema>;
export type VideoTaskRow = typeof videoDownloadTasks.$inferSelect;
export type TranscriptRow = typeof transcripts.$inferSelect;

type Database = DB | KarakeepDBTransaction;

const OPEN_STATUSES = ["pending", "running"] as const;

function toVideoTask(row: VideoTaskRow): VideoTask {
  return zVideoTaskSchema.parse(row);
}

async function assertBookmark(
  db: Database,
  userId: string,
  bookmarkId: string,
): Promise<string> {
  const [bookmark] = await db
    .select({ id: bookmarks.id, type: bookmarks.type, url: bookmarkLinks.url })
    .from(bookmarks)
    .leftJoin(bookmarkLinks, eq(bookmarkLinks.id, bookmarks.id))
    .where(and(eq(bookmarks.id, bookmarkId), eq(bookmarks.userId, userId)))
    .limit(1);
  if (!bookmark) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Bookmark not found" });
  }
  if (bookmark.type !== "link" || !bookmark.url) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Video download tasks can only be created for link bookmarks",
    });
  }
  return bookmark.url;
}

export class VideoTasks {
  /**
   * Creates a download task for a link bookmark. When the bookmark already
   * has an open task, that one is returned instead of creating a duplicate.
   */
  static async createTask(
    db: Database,
    input: {
      userId: string;
      bookmarkId: string;
      awemeId?: string;
      /** Defaults to the bookmark's own URL. */
      url?: string;
    },
  ): Promise<{ task: VideoTask; created: boolean }> {
    const url =
      input.url ?? (await assertBookmark(db, input.userId, input.bookmarkId));

    const [openTask] = await db
      .select()
      .from(videoDownloadTasks)
      .where(
        and(
          eq(videoDownloadTasks.bookmarkId, input.bookmarkId),
          eq(videoDownloadTasks.userId, input.userId),
          inArray(videoDownloadTasks.status, [...OPEN_STATUSES]),
        ),
      )
      .limit(1);
    if (openTask) {
      return { task: toVideoTask(openTask), created: false };
    }

    const [row] = await db
      .insert(videoDownloadTasks)
      .values({
        userId: input.userId,
        bookmarkId: input.bookmarkId,
        url,
        awemeId: input.awemeId,
      })
      .returning();
    return { task: toVideoTask(row), created: true };
  }

  /**
   * Atomically claims the oldest pending task of the user. When no pending
   * task is left, tasks of other agents that have been stuck in "running"
   * for longer than the stale threshold are preempted instead — an agent
   * that claimed a task and died would otherwise block it forever. Returns
   * null when there's nothing left to do.
   *
   * With `crossUser` (admin API keys), the queue spans all users of the
   * instance.
   */
  static async claimNextTask(
    db: Database,
    input: { userId: string; agentId?: string; crossUser?: boolean },
  ): Promise<VideoTask | null> {
    // better-sqlite3 transactions are synchronous: keep the callback free of
    // any await.
    return await db.transaction((tx) => {
      const staleBefore = new Date(
        Date.now() - serverConfig.videoTasks.staleRunningSecs * 1000,
      );
      const [candidate] = tx
        .select({ id: videoDownloadTasks.id })
        .from(videoDownloadTasks)
        .where(
          and(
            input.crossUser
              ? undefined
              : eq(videoDownloadTasks.userId, input.userId),
            or(
              eq(videoDownloadTasks.status, "pending"),
              // Stale running task of any agent (including ours — a fresh
              // claim of our own stuck task is still the right move).
              and(
                eq(videoDownloadTasks.status, "running"),
                lt(videoDownloadTasks.claimedAt, staleBefore),
              ),
            ),
          ),
        )
        // Prefer real pending work over preempting.
        .orderBy(
          sql`CASE WHEN ${videoDownloadTasks.status} = 'pending' THEN 0 ELSE 1 END`,
          asc(videoDownloadTasks.createdAt),
        )
        .limit(1)
        .all();
      if (!candidate) {
        return null;
      }

      const [claimed] = tx
        .update(videoDownloadTasks)
        .set({
          status: "running",
          agentId: input.agentId ?? null,
          claimedAt: new Date(),
        })
        .where(
          and(
            eq(videoDownloadTasks.id, candidate.id),
            inArray(videoDownloadTasks.status, ["pending", "running"]),
          ),
        )
        .returning()
        .all();
      return claimed ? toVideoTask(claimed) : null;
    });
  }

  static async listTasks(
    db: Database,
    input: {
      userId: string;
      status?: ZVideoTaskStatus;
      bookmarkId?: string;
      limit?: number;
    },
  ): Promise<VideoTask[]> {
    const conditions = [eq(videoDownloadTasks.userId, input.userId)];
    if (input.status) {
      conditions.push(eq(videoDownloadTasks.status, input.status));
    }
    if (input.bookmarkId) {
      conditions.push(eq(videoDownloadTasks.bookmarkId, input.bookmarkId));
    }
    const rows = await db
      .select()
      .from(videoDownloadTasks)
      .where(and(...conditions))
      .orderBy(desc(videoDownloadTasks.createdAt))
      .limit(Math.min(input.limit ?? 50, 200));
    return rows.map(toVideoTask);
  }

  /**
   * Fetches a task row. With `crossUser` (admin API keys), the task is
   * looked up across all users so one admin agent can serve everyone.
   */
  private static async getTaskRow(
    db: Database,
    input: { userId: string; taskId: string; crossUser?: boolean },
  ): Promise<VideoTaskRow> {
    const [row] = await db
      .select()
      .from(videoDownloadTasks)
      .where(
        input.crossUser
          ? eq(videoDownloadTasks.id, input.taskId)
          : and(
              eq(videoDownloadTasks.id, input.taskId),
              eq(videoDownloadTasks.userId, input.userId),
            ),
      )
      .limit(1);
    if (!row) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
    }
    return row;
  }

  static async getTask(
    db: Database,
    input: { userId: string; taskId: string; crossUser?: boolean },
  ): Promise<VideoTask> {
    return toVideoTask(await this.getTaskRow(db, input));
  }

  /**
   * Marks a task as completed and records the agent's result. When the agent
   * uploaded the video itself, the asset is attached to the bookmark as its
   * video (replacing a previously attached one).
   */
  static async completeTask(
    db: Database,
    input: {
      userId: string;
      taskId: string;
      crossUser?: boolean;
    } & ZVideoTaskResult,
  ): Promise<VideoTask> {
    const row = await this.getTaskRow(db, input);
    const task = toVideoTask(row);
    // The task may belong to a different user than the reporting admin key.
    const ownerId = row.userId;
    if (task.status === "completed") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Task is already completed",
      });
    }

    if (input.assetId) {
      await this.attachVideoAsset(db, {
        userId: ownerId,
        bookmarkId: task.bookmarkId,
        assetId: input.assetId,
      });
    }

    const updated = await db
      .update(videoDownloadTasks)
      .set({
        status: "completed",
        ossUrl: input.ossUrl ?? null,
        assetId: input.assetId ?? null,
        localPath: input.localPath ?? null,
        cdnUrl: input.cdnUrl ?? null,
        sizeBytes: input.sizeBytes ?? null,
        durationSecs: input.durationSecs ?? null,
        error: null,
        completedAt: new Date(),
      })
      .where(eq(videoDownloadTasks.id, input.taskId))
      .returning();

    if (input.transcript) {
      await this.saveTranscript(db, {
        userId: ownerId,
        bookmarkId: task.bookmarkId,
        transcript: input.transcript,
        durationSecs: input.durationSecs ?? null,
      });
    }

    return toVideoTask(updated[0]!);
  }

  static async failTask(
    db: Database,
    input: {
      userId: string;
      taskId: string;
      error: string;
      crossUser?: boolean;
    },
  ): Promise<VideoTask> {
    const task = await this.getTask(db, input);
    if (task.status === "completed") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Task is already completed",
      });
    }
    const [row] = await db
      .update(videoDownloadTasks)
      .set({
        status: "failed",
        error: input.error,
        completedAt: new Date(),
      })
      .where(eq(videoDownloadTasks.id, input.taskId))
      .returning();
    return toVideoTask(row);
  }

  /**
   * Reopens a failed task (e.g. to retry it with a different agent). Running
   * tasks are reset to pending so that they can be claimed again.
   */
  static async resetTask(
    db: Database,
    input: { userId: string; taskId: string; crossUser?: boolean },
  ): Promise<VideoTask> {
    await this.getTaskRow(db, input);
    const [row] = await db
      .update(videoDownloadTasks)
      .set({
        status: "pending",
        agentId: null,
        claimedAt: null,
        completedAt: null,
        error: null,
      })
      .where(eq(videoDownloadTasks.id, input.taskId))
      .returning();
    return toVideoTask(row);
  }

  /**
   * The OSS address of the latest completed video task of a bookmark, or
   * null when the video lives in the karakeep asset store (or no task
   * completed yet).
   */
  static async getOssUrlForBookmark(
    db: Database,
    input: { userId: string; bookmarkId: string; crossUser?: boolean },
  ): Promise<string | null> {
    const [row] = await db
      .select({ ossUrl: videoDownloadTasks.ossUrl })
      .from(videoDownloadTasks)
      .where(
        and(
          eq(videoDownloadTasks.bookmarkId, input.bookmarkId),
          input.crossUser
            ? undefined
            : eq(videoDownloadTasks.userId, input.userId),
          eq(videoDownloadTasks.status, "completed"),
          isNotNull(videoDownloadTasks.ossUrl),
        ),
      )
      // The latest completed task wins; older ones were replaced.
      .orderBy(desc(videoDownloadTasks.completedAt))
      .limit(1);
    return row?.ossUrl ?? null;
  }

  /**
   * The per-agent overview of the video download tasks: how many tasks each
   * agent has in every status and when it was last active, plus the most
   * recent failed tasks (with their errors) for quick triage.
   */
  static async getAgentOverview(
    db: Database,
    userId: string,
    crossUser?: boolean,
  ) {
    const rows = await db
      .select({
        agentId: videoDownloadTasks.agentId,
        status: videoDownloadTasks.status,
        numTasks: count(),
        lastActivity: sql<
          number | null
        >`max(coalesce(${videoDownloadTasks.completedAt}, ${videoDownloadTasks.claimedAt}, ${videoDownloadTasks.createdAt}))`,
      })
      .from(videoDownloadTasks)
      .where(crossUser ? undefined : eq(videoDownloadTasks.userId, userId))
      .groupBy(videoDownloadTasks.agentId, videoDownloadTasks.status);

    const agents = new Map<
      string,
      {
        agentId: string | null;
        pending: number;
        running: number;
        completed: number;
        failed: number;
        lastActivityAt: Date | null;
      }
    >();
    for (const row of rows) {
      const key = row.agentId ?? "";
      const agent = agents.get(key) ?? {
        agentId: row.agentId,
        pending: 0,
        running: 0,
        completed: 0,
        failed: 0,
        lastActivityAt: null as Date | null,
      };
      agent[row.status as "pending" | "running" | "completed" | "failed"] =
        row.numTasks;
      // The timestamps are stored as epoch seconds.
      const activity =
        typeof row.lastActivity === "number" && row.lastActivity > 0
          ? new Date(row.lastActivity * 1000)
          : null;
      if (
        activity &&
        (!agent.lastActivityAt || activity > agent.lastActivityAt)
      ) {
        agent.lastActivityAt = activity;
      }
      agents.set(key, agent);
    }

    const recentFailed = await db
      .select({
        id: videoDownloadTasks.id,
        bookmarkId: videoDownloadTasks.bookmarkId,
        url: videoDownloadTasks.url,
        error: videoDownloadTasks.error,
        completedAt: videoDownloadTasks.completedAt,
      })
      .from(videoDownloadTasks)
      .where(
        and(
          crossUser ? undefined : eq(videoDownloadTasks.userId, userId),
          eq(videoDownloadTasks.status, "failed"),
        ),
      )
      .orderBy(desc(videoDownloadTasks.completedAt))
      .limit(20);

    return {
      agents: [...agents.values()].sort(
        (a, b) =>
          (b.lastActivityAt?.getTime() ?? 0) -
          (a.lastActivityAt?.getTime() ?? 0),
      ),
      recentFailed,
    };
  }

  /**
   * The recent tasks of one agent (or the unclaimed pending ones), newest
   * first.
   */
  static async getAgentTasks(
    db: Database,
    input: {
      userId: string;
      agentId: string | null;
      status?: "pending" | "running" | "completed" | "failed";
      limit: number;
      crossUser?: boolean;
    },
  ) {
    const conditions = [
      input.crossUser ? undefined : eq(videoDownloadTasks.userId, input.userId),
      input.agentId === null
        ? isNull(videoDownloadTasks.agentId)
        : eq(videoDownloadTasks.agentId, input.agentId),
    ];
    if (input.status) {
      conditions.push(eq(videoDownloadTasks.status, input.status));
    }
    return db
      .select({
        id: videoDownloadTasks.id,
        bookmarkId: videoDownloadTasks.bookmarkId,
        url: videoDownloadTasks.url,
        status: videoDownloadTasks.status,
        error: videoDownloadTasks.error,
        ossUrl: videoDownloadTasks.ossUrl,
        assetId: videoDownloadTasks.assetId,
        createdAt: videoDownloadTasks.createdAt,
        completedAt: videoDownloadTasks.completedAt,
      })
      .from(videoDownloadTasks)
      .where(and(...conditions))
      .orderBy(desc(videoDownloadTasks.createdAt))
      .limit(input.limit);
  }

  static async getTranscript(
    db: Database,
    input: { userId: string; bookmarkId: string; crossUser?: boolean },
  ): Promise<TranscriptRow | null> {
    const [row] = await db
      .select()
      .from(transcripts)
      .where(
        and(
          eq(transcripts.bookmarkId, input.bookmarkId),
          input.crossUser ? undefined : eq(transcripts.userId, input.userId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  static async saveTranscript(
    db: Database,
    input: {
      userId: string;
      bookmarkId: string;
      transcript: ZTranscript;
      durationSecs?: number | null;
    },
  ): Promise<void> {
    await db
      .insert(transcripts)
      .values({
        userId: input.userId,
        bookmarkId: input.bookmarkId,
        provider: input.transcript.provider,
        language: input.transcript.language,
        text: input.transcript.text,
        segments: input.transcript.segments,
        durationSecs:
          input.transcript.durationSecs ?? input.durationSecs ?? null,
      })
      .onConflictDoUpdate({
        target: transcripts.bookmarkId,
        set: {
          provider: input.transcript.provider,
          language: input.transcript.language,
          text: input.transcript.text,
          segments: input.transcript.segments,
          durationSecs:
            input.transcript.durationSecs ?? input.durationSecs ?? null,
        },
      });
  }

  /**
   * Attaches an uploaded asset to a bookmark as its video, replacing the
   * video asset that was there before (if any).
   */
  private static async attachVideoAsset(
    db: Database,
    input: { userId: string; bookmarkId: string; assetId: string },
  ): Promise<void> {
    const [asset] = await db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.id, input.assetId), eq(assets.userId, input.userId)))
      .limit(1);
    if (!asset) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Asset not found" });
    }

    await db
      .update(assets)
      .set({
        bookmarkId: input.bookmarkId,
        assetType: AssetTypes.LINK_VIDEO,
      })
      .where(eq(assets.id, input.assetId));

    // The bookmark has at most one video asset; silently drop the old one.
    const rows = await db
      .select({ id: assets.id })
      .from(assets)
      .where(
        and(
          eq(assets.bookmarkId, input.bookmarkId),
          eq(assets.userId, input.userId),
          eq(assets.assetType, AssetTypes.LINK_VIDEO),
        ),
      )
      .limit(2);
    const oldAsset = rows.find((row) => row.id !== input.assetId);
    if (oldAsset) {
      await db.delete(assets).where(eq(assets.id, oldAsset.id));
      await silentDeleteAsset(input.userId, oldAsset.id);
    }
  }
}
