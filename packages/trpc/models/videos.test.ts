import { beforeEach, describe, expect, test } from "vitest";

import { eq } from "drizzle-orm";

import {
  assets,
  AssetTypes,
  users,
  videoDownloadTasks,
} from "@karakeep/db/schema";
import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";

import { VideoTasks } from "../models/videos";
import type { CustomTestContext, TestDB } from "../testUtils";
import { defaultBeforeEach } from "../testUtils";

beforeEach<CustomTestContext>(defaultBeforeEach(true));

async function seedUser(db: TestDB, email: string) {
  const [user] = await db.select().from(users).where(eq(users.email, email));
  return user;
}

describe("VideoTasks", () => {
  test<CustomTestContext>("createTask creates a pending task for a link bookmark", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://v.douyin.com/21vrbWQIWXU/",
    });

    const { task, created } = await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: bookmark.id,
      awemeId: "7251234567890123456",
    });

    expect(created).toBe(true);
    expect(task.status).toBe("pending");
    expect(task.bookmarkId).toBe(bookmark.id);
    // The url defaults to the bookmark's own url.
    expect(task.url).toBe("https://v.douyin.com/21vrbWQIWXU/");
    expect(task.awemeId).toBe("7251234567890123456");
    expect(task.ossUrl).toBeNull();
    expect(task.agentId).toBeNull();
  });

  test<CustomTestContext>("createTask reuses the open task of the same bookmark", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/video",
    });

    const first = await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: bookmark.id,
    });
    const second = await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: bookmark.id,
    });

    expect(second.created).toBe(false);
    expect(second.task.id).toBe(first.task.id);
  });

  test<CustomTestContext>("createTask rejects non-link bookmarks", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.TEXT,
      text: "not a link",
    });

    await expect(
      VideoTasks.createTask(db, {
        userId: user.id,
        bookmarkId: bookmark.id,
      }),
    ).rejects.toThrow(/link bookmarks/);
  });

  test<CustomTestContext>("claimNextTask claims the oldest pending task once", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const firstBookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/1",
    });
    const first = await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: firstBookmark.id,
    });
    const secondBookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/2",
    });
    await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: secondBookmark.id,
    });

    const claimed = await VideoTasks.claimNextTask(db, {
      userId: user.id,
      agentId: "agent-1",
    });
    expect(claimed?.id).toBe(first.task.id);
    expect(claimed?.status).toBe("running");
    expect(claimed?.agentId).toBe("agent-1");
    expect(claimed?.claimedAt).not.toBeNull();

    // The claimed task isn't handed out again.
    const second = await VideoTasks.claimNextTask(db, { userId: user.id });
    expect(second?.id).not.toBe(first.task.id);
    expect(second?.status).toBe("running");
    expect(second?.agentId).toBeNull();

    // Eventually there's nothing left.
    const third = await VideoTasks.claimNextTask(db, { userId: user.id });
    expect(third).toBeNull();
  });

  test<CustomTestContext>("an admin agent claims and completes tasks of all users", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const otherUser = await seedUser(db, "test2@test.com");
    const bookmark = await apiCallers[1].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/video",
    });
    await VideoTasks.createTask(db, {
      userId: otherUser.id,
      bookmarkId: bookmark.id,
    });

    // Without crossUser the admin only sees their own (empty) queue.
    const ownQueue = await VideoTasks.claimNextTask(db, {
      userId: user.id,
      agentId: "admin-agent",
    });
    expect(ownQueue).toBeNull();

    // With crossUser the admin agent picks up the other user's task...
    const claimed = await VideoTasks.claimNextTask(db, {
      userId: user.id,
      agentId: "admin-agent",
      crossUser: true,
    });
    expect(claimed?.id).toBeDefined();

    // ...and the result lands on the task owner's bookmark.
    const completed = await VideoTasks.completeTask(db, {
      userId: user.id,
      taskId: claimed!.id,
      crossUser: true,
      ossUrl: "https://oss.example.com/video.mp4",
      sizeBytes: 10,
      transcript: {
        provider: "qwen",
        language: "Chinese",
        text: "跨用户文稿",
        segments: [],
        durationSecs: 5,
      },
    });
    expect(completed.status).toBe("completed");
    expect(completed.ossUrl).toBe("https://oss.example.com/video.mp4");

    const transcript = await VideoTasks.getTranscript(db, {
      userId: otherUser.id,
      bookmarkId: bookmark.id,
    });
    expect(transcript?.text).toBe("跨用户文稿");
  });

  test<CustomTestContext>("claimNextTask preempts stale running tasks", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/video",
    });
    const { task } = await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: bookmark.id,
    });
    await VideoTasks.claimNextTask(db, {
      userId: user.id,
      agentId: "dead-agent",
    });

    // Simulate the dead agent: claimed long ago and never completed.
    await db
      .update(videoDownloadTasks)
      .set({ claimedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) })
      .where(eq(videoDownloadTasks.id, task.id));

    // A healthy agent with no pending work preempts the stale claim.
    const claimed = await VideoTasks.claimNextTask(db, {
      userId: user.id,
      agentId: "healthy-agent",
    });
    expect(claimed?.id).toBe(task.id);
    expect(claimed?.status).toBe("running");
    expect(claimed?.agentId).toBe("healthy-agent");

    // A fresh claim isn't preempted again.
    const again = await VideoTasks.claimNextTask(db, { userId: user.id });
    expect(again).toBeNull();
  });

  test<CustomTestContext>("claimNextTask prefers pending work over preempting", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const staleBookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/stale",
    });
    const { task: staleTask } = await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: staleBookmark.id,
    });
    await VideoTasks.claimNextTask(db, {
      userId: user.id,
      agentId: "dead-agent",
    });
    await db
      .update(videoDownloadTasks)
      .set({ claimedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) })
      .where(eq(videoDownloadTasks.id, staleTask.id));

    const pendingBookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/pending",
    });
    await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: pendingBookmark.id,
    });

    const claimed = await VideoTasks.claimNextTask(db, {
      userId: user.id,
      agentId: "healthy-agent",
    });
    expect(claimed?.id).not.toBe(staleTask.id);
    expect(claimed?.url).toBe("https://example.com/pending");
  });

  test<CustomTestContext>("completeTask records the result and the transcript", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/video",
    });
    const { task } = await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: bookmark.id,
    });

    const completed = await VideoTasks.completeTask(db, {
      userId: user.id,
      taskId: task.id,
      ossUrl: "https://oss.example.com/videos/7251234567890123456.mp4",
      sizeBytes: 12345,
      durationSecs: 120,
      transcript: {
        provider: "whisper",
        language: "zh",
        text: "你好，世界",
        segments: [{ start: 0, end: 2, text: "你好，世界" }],
      },
    });

    expect(completed.status).toBe("completed");
    expect(completed.ossUrl).toBe(
      "https://oss.example.com/videos/7251234567890123456.mp4",
    );
    expect(completed.sizeBytes).toBe(12345);
    expect(completed.completedAt).not.toBeNull();

    const transcript = await VideoTasks.getTranscript(db, {
      userId: user.id,
      bookmarkId: bookmark.id,
    });
    expect(transcript?.text).toBe("你好，世界");
    expect(transcript?.provider).toBe("whisper");
    expect(transcript?.durationSecs).toBe(120);

    // Reporting twice is rejected.
    await expect(
      VideoTasks.completeTask(db, {
        userId: user.id,
        taskId: task.id,
        ossUrl: "https://oss.example.com/again.mp4",
      }),
    ).rejects.toThrow(/already completed/);
  });

  test<CustomTestContext>("completeTask attaches the uploaded asset as the bookmark's video", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/video",
    });
    const { task } = await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: bookmark.id,
    });

    const [asset] = await db
      .insert(assets)
      .values({
        id: "asset-1",
        userId: user.id,
        assetType: AssetTypes.USER_UPLOADED,
        contentType: "video/mp4",
        size: 1,
      })
      .returning();

    await VideoTasks.completeTask(db, {
      userId: user.id,
      taskId: task.id,
      assetId: asset.id,
    });

    const [attached] = await db
      .select()
      .from(assets)
      .where(eq(assets.id, asset.id));
    expect(attached.bookmarkId).toBe(bookmark.id);
    expect(attached.assetType).toBe(AssetTypes.LINK_VIDEO);
    const updatedTask = await VideoTasks.getTask(db, {
      userId: user.id,
      taskId: task.id,
    });
    expect(updatedTask.assetId).toBe(asset.id);
  });

  test<CustomTestContext>("completeTask replaces the bookmark's previous video asset", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/video",
    });
    const { task } = await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: bookmark.id,
    });

    await db.insert(assets).values({
      id: "asset-old",
      userId: user.id,
      assetType: AssetTypes.LINK_VIDEO,
      bookmarkId: bookmark.id,
      contentType: "video/mp4",
      size: 1,
    });
    const [newAsset] = await db
      .insert(assets)
      .values({
        id: "asset-new",
        userId: user.id,
        assetType: AssetTypes.USER_UPLOADED,
        contentType: "video/mp4",
        size: 1,
      })
      .returning();

    await VideoTasks.completeTask(db, {
      userId: user.id,
      taskId: task.id,
      assetId: newAsset.id,
    });

    const remaining = await db.select().from(assets);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe("asset-new");
    expect(remaining[0].assetType).toBe(AssetTypes.LINK_VIDEO);
  });

  test<CustomTestContext>("failTask records the error and resetTask reopens it", async ({
    db,
    apiCallers,
  }) => {
    const user = await seedUser(db, "test1@test.com");
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/video",
    });
    const { task } = await VideoTasks.createTask(db, {
      userId: user.id,
      bookmarkId: bookmark.id,
    });

    const failed = await VideoTasks.failTask(db, {
      userId: user.id,
      taskId: task.id,
      error: "TikHub balance exhausted",
    });
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe("TikHub balance exhausted");

    const reset = await VideoTasks.resetTask(db, {
      userId: user.id,
      taskId: task.id,
    });
    expect(reset.status).toBe("pending");
    expect(reset.error).toBeNull();
    expect(reset.agentId).toBeNull();
  });

  test<CustomTestContext>("tasks are isolated per user", async ({
    db,
    apiCallers,
  }) => {
    const user1 = await seedUser(db, "test1@test.com");
    const user2 = await seedUser(db, "test2@test.com");
    const bookmark = await apiCallers[0].bookmarks.createBookmark({
      type: BookmarkTypes.LINK,
      url: "https://example.com/video",
    });
    const { task } = await VideoTasks.createTask(db, {
      userId: user1.id,
      bookmarkId: bookmark.id,
    });

    await expect(
      VideoTasks.getTask(db, { userId: user2.id, taskId: task.id }),
    ).rejects.toThrow(/not found/i);

    // user2 sees no tasks, and claiming for user2 yields nothing.
    expect(await VideoTasks.claimNextTask(db, { userId: user2.id })).toBeNull();
  });
});
