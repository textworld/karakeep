import { OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import * as z from "zod";

import {
  zCreateVideoTaskSchema,
  zTranscriptSchema,
  zVideoTaskResultSchema,
  zVideoTaskStatusSchema,
} from "@karakeep/shared/types/videos";

import { BearerAuth } from "./common";
import { ErrorSchema, UnauthorizedResponse } from "./errors";
import { VideoTaskSchema } from "./types";

export const registry = new OpenAPIRegistry();
export const VideoTaskIdSchema = registry.registerParameter(
  "VideoTaskId",
  z.string().openapi({
    param: {
      name: "taskId",
      in: "path",
    },
    description: "The unique identifier of the video download task.",
  }),
);

export const VideoBookmarkIdSchema = registry.registerParameter(
  "VideoBookmarkId",
  z.string().openapi({
    param: {
      name: "bookmarkId",
      in: "path",
    },
    description: "The unique identifier of the bookmark.",
  }),
);

const TranscriptSchema = zTranscriptSchema.openapi("Transcript");

registry.registerPath({
  operationId: "listVideoTasks",
  method: "get",
  path: "/videos/tasks",
  description:
    "List the video download tasks. These are executed by external agents, not by karakeep itself.",
  summary: "List video download tasks",
  tags: ["Videos"],
  security: [{ [BearerAuth.name]: [] }],
  request: {
    query: z.object({
      status: zVideoTaskStatusSchema
        .optional()
        .describe("Only return tasks with this status."),
      bookmarkId: z
        .string()
        .optional()
        .describe("Only return tasks of this bookmark."),
      limit: z
        .number()
        .optional()
        .describe("Maximum number of tasks to return (1-200). Defaults to 50."),
    }),
  },
  responses: {
    200: {
      description: "The video download tasks.",
      content: {
        "application/json": {
          schema: z.object({ tasks: z.array(VideoTaskSchema) }),
        },
      },
    },
    401: UnauthorizedResponse,
  },
});

registry.registerPath({
  operationId: "getVideoTask",
  method: "get",
  path: "/videos/tasks/{taskId}",
  description: "Get a single video download task by its id.",
  summary: "Get a video download task",
  tags: ["Videos"],
  security: [{ [BearerAuth.name]: [] }],
  request: {
    params: z.object({ taskId: VideoTaskIdSchema }),
  },
  responses: {
    200: {
      description: "The video download task.",
      content: {
        "application/json": {
          schema: z.object({ task: VideoTaskSchema }),
        },
      },
    },
    401: UnauthorizedResponse,
    404: {
      description: "The task doesn't exist.",
      content: {
        "application/json": {
          schema: ErrorSchema,
        },
      },
    },
  },
});

registry.registerPath({
  operationId: "createVideoTask",
  method: "post",
  path: "/videos/tasks",
  description:
    "Create a video download task for a link bookmark, for an external agent to pick up. " +
    "Returns the already open task instead when the bookmark has one.",
  summary: "Create a video download task",
  tags: ["Videos"],
  security: [{ [BearerAuth.name]: [] }],
  request: {
    body: {
      description: "The bookmark to create the task for.",
      content: {
        "application/json": {
          schema: zCreateVideoTaskSchema,
        },
      },
    },
  },
  responses: {
    201: {
      description: "A new task was created.",
      content: {
        "application/json": {
          schema: z.object({
            task: VideoTaskSchema,
            created: z.boolean(),
          }),
        },
      },
    },
    200: {
      description:
        "The bookmark already had an open task, it is returned without creating a new one.",
      content: {
        "application/json": {
          schema: z.object({
            task: VideoTaskSchema,
            created: z.boolean(),
          }),
        },
      },
    },
    401: UnauthorizedResponse,
  },
});

registry.registerPath({
  operationId: "claimVideoTask",
  method: "post",
  path: "/videos/tasks/claim",
  description:
    "Atomically claims the oldest pending video download task. Agents call this to pick up work; " +
    "the claimed task is returned with its url (and awemeId for Douyin links).",
  summary: "Claim the next video download task",
  tags: ["Videos"],
  security: [{ [BearerAuth.name]: [] }],
  request: {
    body: {
      description: "An optional identifier of the claiming agent.",
      content: {
        "application/json": {
          schema: z
            .object({
              agentId: z.string().optional(),
            })
            .optional(),
        },
      },
    },
  },
  responses: {
    200: {
      description:
        "The claimed task, or a null task when there's nothing left to do.",
      content: {
        "application/json": {
          schema: z.object({
            task: VideoTaskSchema.nullable(),
          }),
        },
      },
    },
    401: UnauthorizedResponse,
  },
});

registry.registerPath({
  operationId: "completeVideoTask",
  method: "post",
  path: "/videos/tasks/{taskId}/complete",
  description:
    "Mark a video download task as completed and record the agent's result: " +
    "the video's object storage (OSS) address, an uploaded asset " +
    "(upload the file through `POST /api/v1/assets` first), its size and duration, " +
    "and optionally the video's transcript.",
  summary: "Report a video download task as completed",
  tags: ["Videos"],
  security: [{ [BearerAuth.name]: [] }],
  request: {
    params: z.object({ taskId: VideoTaskIdSchema }),
    body: {
      description: "The result of the download.",
      content: {
        "application/json": {
          schema: zVideoTaskResultSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: "The completed task.",
      content: {
        "application/json": {
          schema: z.object({ task: VideoTaskSchema }),
        },
      },
    },
    401: UnauthorizedResponse,
    404: {
      description: "The task doesn't exist.",
      content: {
        "application/json": {
          schema: ErrorSchema,
        },
      },
    },
  },
});

registry.registerPath({
  operationId: "failVideoTask",
  method: "post",
  path: "/videos/tasks/{taskId}/fail",
  description: "Mark a video download task as failed, with an error message.",
  summary: "Report a video download task as failed",
  tags: ["Videos"],
  security: [{ [BearerAuth.name]: [] }],
  request: {
    params: z.object({ taskId: VideoTaskIdSchema }),
    body: {
      description: "The error message.",
      content: {
        "application/json": {
          schema: z.object({
            error: z.string(),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      description: "The failed task.",
      content: {
        "application/json": {
          schema: z.object({ task: VideoTaskSchema }),
        },
      },
    },
    401: UnauthorizedResponse,
    404: {
      description: "The task doesn't exist.",
      content: {
        "application/json": {
          schema: ErrorSchema,
        },
      },
    },
  },
});

registry.registerPath({
  operationId: "resetVideoTask",
  method: "post",
  path: "/videos/tasks/{taskId}/reset",
  description:
    "Reopen a failed or stuck video download task so that an agent can claim it again.",
  summary: "Reset a video download task",
  tags: ["Videos"],
  security: [{ [BearerAuth.name]: [] }],
  request: {
    params: z.object({ taskId: VideoTaskIdSchema }),
  },
  responses: {
    200: {
      description: "The reset task.",
      content: {
        "application/json": {
          schema: z.object({ task: VideoTaskSchema }),
        },
      },
    },
    401: UnauthorizedResponse,
    404: {
      description: "The task doesn't exist.",
      content: {
        "application/json": {
          schema: ErrorSchema,
        },
      },
    },
  },
});

registry.registerPath({
  operationId: "getVideoTranscript",
  method: "get",
  path: "/videos/transcripts/{bookmarkId}",
  description:
    "Get the transcript (文稿) of a bookmark's video, as reported by the download agent.",
  summary: "Get a bookmark's video transcript",
  tags: ["Videos"],
  security: [{ [BearerAuth.name]: [] }],
  request: {
    params: z.object({ bookmarkId: VideoBookmarkIdSchema }),
  },
  responses: {
    200: {
      description: "The transcript, or null when the video has none.",
      content: {
        "application/json": {
          schema: z.object({ transcript: TranscriptSchema.nullable() }),
        },
      },
    },
    401: UnauthorizedResponse,
  },
});
