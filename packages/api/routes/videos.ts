// The API the external video download agents talk to. Karakeep doesn't
// download videos itself: agents claim the pending tasks here, download the
// videos elsewhere, and report the results back — the video's object storage
// (OSS) address, optionally a file uploaded through `POST /api/v1/assets`,
// and the video's transcript (文稿).

import { zValidator } from "@hono/zod-validator";
import { TRPCError } from "@trpc/server";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { VideoTasks } from "@karakeep/trpc/models/videos";
import { qiniuSignedDownloadUrl } from "@karakeep/trpc/lib/qiniu";
import {
  zCreateVideoTaskSchema,
  zVideoTaskResultSchema,
  zVideoTaskStatusSchema,
} from "@karakeep/shared/types/videos";
import serverConfig from "@karakeep/shared/config";
import type { Context } from "@karakeep/trpc";

import { apiKeyScopeMiddleware } from "../middlewares/apiKeyScopes";
import { authMiddleware } from "../middlewares/auth";
import { createRateLimitMiddleware } from "../middlewares/rateLimit";
import { rejectMutationInReadOnlyMode } from "../middlewares/readOnlyMode";

const app = new Hono<{
  Variables: {
    ctx: Context;
  };
}>()
  .use(authMiddleware)
  // Models throw TRPCErrors; map them onto HTTP statuses.
  .onError((error, _c) => {
    if (error instanceof TRPCError) {
      const status = error.code === "NOT_FOUND" ? 404 : 400;
      throw new HTTPException(status, { message: error.message });
    }
    throw error;
  })
  .get(
    "/tasks",
    apiKeyScopeMiddleware("videos", "read"),
    zValidator(
      "query",
      z.object({
        status: zVideoTaskStatusSchema.optional(),
        bookmarkId: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      }),
    ),
    async (c) => {
      const query = c.req.valid("query");
      const tasks = await VideoTasks.listTasks(c.var.ctx.db, {
        userId: c.var.ctx.user.id,
        ...query,
      });
      return c.json({ tasks });
    },
  )
  .post(
    "/tasks",
    rejectMutationInReadOnlyMode,
    apiKeyScopeMiddleware("videos", "readwrite"),
    zValidator("json", zCreateVideoTaskSchema),
    async (c) => {
      const input = c.req.valid("json");
      const { task, created } = await VideoTasks.createTask(c.var.ctx.db, {
        userId: c.var.ctx.user.id,
        ...input,
      });
      return c.json({ task, created }, created ? 201 : 200);
    },
  )
  .post(
    "/tasks/claim",
    rejectMutationInReadOnlyMode,
    apiKeyScopeMiddleware("videos", "readwrite"),
    createRateLimitMiddleware({
      name: "videos.claim",
      windowMs: 10_000,
      maxRequests: 60,
    }),
    zValidator("json", z.object({ agentId: z.string().max(256).optional() })),
    async (c) => {
      const { agentId } = c.req.valid("json");
      const task = await VideoTasks.claimNextTask(c.var.ctx.db, {
        userId: c.var.ctx.user.id,
        agentId,
      });
      if (!task) {
        return c.json({ task: null });
      }
      return c.json({ task });
    },
  )
  .post(
    "/tasks/:taskId/complete",
    rejectMutationInReadOnlyMode,
    apiKeyScopeMiddleware("videos", "readwrite"),
    createRateLimitMiddleware({
      name: "videos.complete",
      windowMs: 60_000,
      maxRequests: 120,
    }),
    zValidator("json", zVideoTaskResultSchema),
    async (c) => {
      const input = c.req.valid("json");
      const task = await VideoTasks.completeTask(c.var.ctx.db, {
        userId: c.var.ctx.user.id,
        taskId: c.req.param("taskId"),
        ...input,
      });
      return c.json({ task });
    },
  )
  .post(
    "/tasks/:taskId/fail",
    rejectMutationInReadOnlyMode,
    apiKeyScopeMiddleware("videos", "readwrite"),
    zValidator("json", z.object({ error: z.string().min(1).max(4000) })),
    async (c) => {
      const { error } = c.req.valid("json");
      const task = await VideoTasks.failTask(c.var.ctx.db, {
        userId: c.var.ctx.user.id,
        taskId: c.req.param("taskId"),
        error,
      });
      return c.json({ task });
    },
  )
  .post(
    "/tasks/:taskId/reset",
    rejectMutationInReadOnlyMode,
    apiKeyScopeMiddleware("videos", "readwrite"),
    async (c) => {
      const task = await VideoTasks.resetTask(c.var.ctx.db, {
        userId: c.var.ctx.user.id,
        taskId: c.req.param("taskId"),
      });
      return c.json({ task });
    },
  )
  .get("/oss-redirect/:bookmarkId", async (c) => {
    // Streams the video through a short-lived signed URL. No API-key scope:
    // the web player (session cookie) uses this route.
    const ossUrl = await VideoTasks.getOssUrlForBookmark(c.var.ctx.db, {
      userId: c.var.ctx.user.id,
      bookmarkId: c.req.param("bookmarkId"),
    });
    if (!ossUrl) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "No OSS video for this bookmark",
      });
    }
    if (!serverConfig.qiniu.accessKey || !serverConfig.qiniu.secretKey) {
      // Without credentials the plain URL is the best we can do (public
      // buckets work, private ones answer 401).
      return c.redirect(ossUrl);
    }
    return c.redirect(
      qiniuSignedDownloadUrl(
        ossUrl,
        serverConfig.qiniu.accessKey,
        serverConfig.qiniu.secretKey,
        // The player streams the file once; an hour is plenty and the
        // redirect is regenerated on every visit.
        3600,
      ),
    );
  })
  .get("/tasks/:taskId", apiKeyScopeMiddleware("videos", "read"), async (c) => {
    const task = await VideoTasks.getTask(c.var.ctx.db, {
      userId: c.var.ctx.user.id,
      taskId: c.req.param("taskId"),
    });
    return c.json({ task });
  })
  .get(
    "/transcripts/:bookmarkId",
    apiKeyScopeMiddleware("videos", "read"),
    async (c) => {
      const transcript = await VideoTasks.getTranscript(c.var.ctx.db, {
        userId: c.var.ctx.user.id,
        bookmarkId: c.req.param("bookmarkId"),
      });
      return c.json({ transcript });
    },
  );

export default app;
