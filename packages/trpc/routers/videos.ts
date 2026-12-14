import { z } from "zod";

import { router, authedProcedure } from "../index";
import { VideoTasks } from "../models/videos";

const authedVideoProcedure = authedProcedure;

export const videosAppRouter = router({
  // The per-agent overview of the video download tasks, for the admin UI.
  // Admins see the tasks of every user of the instance.
  agentsOverview: authedVideoProcedure.query(({ ctx }) =>
    VideoTasks.getAgentOverview(ctx.db, ctx.user.id, ctx.user.role === "admin"),
  ),
  // The recent tasks of one agent (agentId = null means unclaimed).
  agentTasks: authedVideoProcedure
    .input(
      z.object({
        agentId: z.string().nullable(),
        status: z
          .enum(["pending", "running", "completed", "failed"])
          .optional(),
        limit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(({ ctx, input }) =>
      VideoTasks.getAgentTasks(ctx.db, {
        userId: ctx.user.id,
        agentId: input.agentId,
        status: input.status,
        limit: input.limit,
        crossUser: ctx.user.role === "admin",
      }),
    ),
  // Reopens a failed (or stuck) task so an agent can claim it again.
  resetTask: authedVideoProcedure
    .input(z.object({ taskId: z.string() }))
    .mutation(({ ctx, input }) =>
      VideoTasks.resetTask(ctx.db, {
        userId: ctx.user.id,
        taskId: input.taskId,
      }),
    ),
});
