import { router, authedProcedure } from "../index";
import { VideoTasks } from "../models/videos";

const authedVideoProcedure = authedProcedure;

export const videosAppRouter = router({
  // The per-agent overview of the video download tasks, for the admin UI.
  agentsOverview: authedVideoProcedure.query(({ ctx }) =>
    VideoTasks.getAgentOverview(ctx.db, ctx.user.id),
  ),
});
