// Tools for the video download workflow. Karakeep doesn't download videos
// itself: download tasks are executed by external agents, which claim them
// here and report the video's object storage (OSS) address and transcript
// (文稿) back. Note that agents that upload the video file itself should use
// the REST API (`POST /api/v1/assets`, then complete the task with the
// returned assetId), since MCP tools can't carry files.

import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";

import { karakeepClient, registerTool } from "./shared";
import { toMcpToolError } from "./utils";

const taskDetails = (task: {
  id: string;
  bookmarkId: string;
  url: string;
  awemeId: string | null;
  status: string;
  agentId: string | null;
  error: string | null;
  ossUrl: string | null;
  assetId: string | null;
  localPath: string | null;
  cdnUrl: string | null;
}) => `Task ID: ${task.id}
Bookmark ID: ${task.bookmarkId}
URL: ${task.url}
${task.awemeId ? `aweme ID: ${task.awemeId}\n` : ""}Status: ${task.status}${task.agentId ? ` (agent: ${task.agentId})` : ""}
OSS URL: ${task.ossUrl ?? "not reported yet"}
Asset ID: ${task.assetId ?? "not reported yet"}
Local file: ${task.localPath ?? "not reported"}
Douyin CDN url: ${task.cdnUrl ?? "not reported"}${task.error ? `\nError: ${task.error}` : ""}`;

export const listVideoTasksInputSchema = {
  status: z
    .enum(["pending", "running", "completed", "failed"])
    .optional()
    .describe("Only return tasks with this status. Defaults to all statuses."),
  bookmarkId: z
    .string()
    .optional()
    .describe("Only return tasks of this bookmark."),
  limit: z
    .number()
    .optional()
    .describe("Maximum number of tasks to return. Defaults to 50."),
};

export async function listVideoTasksHandler({
  status,
  bookmarkId,
  limit,
}: {
  status?: "pending" | "running" | "completed" | "failed";
  bookmarkId?: string;
  limit?: number;
}): Promise<CallToolResult> {
  const res = await karakeepClient.GET("/videos/tasks", {
    params: { query: { status, bookmarkId, limit } },
  });
  if (!res.data) {
    return toMcpToolError(res.error);
  }
  if (res.data.tasks.length === 0) {
    return {
      content: [{ type: "text", text: "No video download tasks found." }],
    };
  }
  return {
    content: [
      {
        type: "text",
        text: res.data.tasks.map(taskDetails).join("\n\n"),
      },
    ],
  };
}

registerTool(
  "list-video-tasks",
  {
    description:
      "List the video download tasks. Video downloads are executed by external agents, not by karakeep itself.",
    inputSchema: z.object(listVideoTasksInputSchema),
  },
  listVideoTasksHandler,
);

export const claimVideoTaskInputSchema = {
  agentId: z
    .string()
    .optional()
    .describe(
      "An identifier of the claiming agent (e.g. its hostname), recorded on the task.",
    ),
};

export async function claimVideoTaskHandler({
  agentId,
}: {
  agentId?: string;
}): Promise<CallToolResult> {
  const res = await karakeepClient.POST("/videos/tasks/claim", {
    body: { agentId },
  });
  if (!res.data) {
    return toMcpToolError(res.error);
  }
  if (!res.data.task) {
    return {
      content: [
        { type: "text", text: "There are no pending video download tasks." },
      ],
    };
  }
  return {
    content: [
      {
        type: "text",
        text: `Claimed task:\n\n${taskDetails(res.data.task)}`,
      },
    ],
  };
}

registerTool(
  "claim-video-task",
  {
    description:
      "Claim the next pending video download task, so an agent can download the video and report the result back with complete-video-task.",
    inputSchema: z.object(claimVideoTaskInputSchema),
  },
  claimVideoTaskHandler,
);

export const createVideoTaskInputSchema = {
  bookmarkId: z
    .string()
    .min(1)
    .describe("The ID of the link bookmark to create the download task for."),
};

export async function createVideoTaskHandler({
  bookmarkId,
}: {
  bookmarkId: string;
}): Promise<CallToolResult> {
  const res = await karakeepClient.POST("/videos/tasks", {
    body: { bookmarkId },
  });
  if (!res.data) {
    return toMcpToolError(res.error);
  }
  return {
    content: [
      {
        type: "text",
        text: `${res.data.created ? "Created" : "Reusing the already open"} task:\n\n${taskDetails(res.data.task)}`,
      },
    ],
  };
}

registerTool(
  "create-video-task",
  {
    description:
      "Create a video download task for a link bookmark, for an external agent to pick up with claim-video-task.",
    inputSchema: z.object(createVideoTaskInputSchema),
  },
  createVideoTaskHandler,
);

export const completeVideoTaskInputSchema = {
  taskId: z.string().min(1).describe("The ID of the claimed task."),
  ossUrl: z
    .string()
    .url()
    .optional()
    .describe(
      "The address of the downloaded video in the agent's object storage (OSS).",
    ),
  assetId: z
    .string()
    .optional()
    .describe(
      "The ID of a video asset uploaded through the REST API (POST /api/v1/assets) to attach to the bookmark.",
    ),
  sizeBytes: z.number().optional().describe("The video's size in bytes."),
  durationSecs: z
    .number()
    .optional()
    .describe("The video's duration in seconds."),
  transcript: z
    .object({
      provider: z.string().optional(),
      language: z.string().optional(),
      text: z.string().min(1).describe("The full transcript text (文稿)."),
      segments: z
        .array(
          z.object({
            start: z.number(),
            end: z.number(),
            text: z.string(),
          }),
        )
        .optional()
        .describe("The transcript's segments, in seconds."),
      durationSecs: z.number().optional(),
    })
    .optional()
    .describe(
      "The video's transcript (文稿), from the agent's speech recognition.",
    ),
};

export async function completeVideoTaskHandler({
  taskId,
  ossUrl,
  assetId,
  sizeBytes,
  durationSecs,
  transcript,
}: {
  taskId: string;
  ossUrl?: string;
  assetId?: string;
  sizeBytes?: number;
  durationSecs?: number;
  transcript?: {
    provider?: string;
    language?: string;
    text: string;
    segments?: { start: number; end: number; text: string }[];
    durationSecs?: number;
  };
}): Promise<CallToolResult> {
  if (!ossUrl && !assetId) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "Either ossUrl or assetId has to be provided.",
        },
      ],
    };
  }
  const res = await karakeepClient.POST("/videos/tasks/{taskId}/complete", {
    params: { path: { taskId } },
    body: { ossUrl, assetId, sizeBytes, durationSecs, transcript },
  });
  if (!res.data) {
    return toMcpToolError(res.error);
  }
  return {
    content: [
      {
        type: "text",
        text: `Task completed:\n\n${taskDetails(res.data.task)}`,
      },
    ],
  };
}

registerTool(
  "complete-video-task",
  {
    description:
      "Report a video download task as completed: the video's OSS address (and/or an uploaded asset id), its size and duration, and optionally its transcript.",
    inputSchema: z.object(completeVideoTaskInputSchema),
  },
  completeVideoTaskHandler,
);

export const failVideoTaskInputSchema = {
  taskId: z.string().min(1).describe("The ID of the claimed task."),
  error: z
    .string()
    .min(1)
    .describe("What went wrong, in a form a human can act on."),
};

export async function failVideoTaskHandler({
  taskId,
  error,
}: {
  taskId: string;
  error: string;
}): Promise<CallToolResult> {
  const res = await karakeepClient.POST("/videos/tasks/{taskId}/fail", {
    params: { path: { taskId } },
    body: { error },
  });
  if (!res.data) {
    return toMcpToolError(res.error);
  }
  return {
    content: [
      {
        type: "text",
        text: `Task failed:\n\n${taskDetails(res.data.task)}`,
      },
    ],
  };
}

registerTool(
  "fail-video-task",
  {
    description: "Report a video download task as failed.",
    inputSchema: z.object(failVideoTaskInputSchema),
  },
  failVideoTaskHandler,
);

export const getVideoTranscriptInputSchema = {
  bookmarkId: z
    .string()
    .min(1)
    .describe("The ID of the bookmark to get the video transcript of."),
};

export async function getVideoTranscriptHandler({
  bookmarkId,
}: {
  bookmarkId: string;
}): Promise<CallToolResult> {
  const res = await karakeepClient.GET("/videos/transcripts/{bookmarkId}", {
    params: { path: { bookmarkId } },
  });
  if (!res.data) {
    return toMcpToolError(res.error);
  }
  if (!res.data.transcript) {
    return {
      content: [
        {
          type: "text",
          text: "This bookmark's video has no transcript (it wasn't reported by any agent yet).",
        },
      ],
    };
  }
  const { transcript } = res.data;
  return {
    content: [
      {
        type: "text",
        text: `${transcript.provider ? `Provider: ${transcript.provider}\n` : ""}${transcript.language ? `Language: ${transcript.language}\n` : ""}${transcript.durationSecs ? `Duration: ${transcript.durationSecs}s\n\n` : "\n"}${transcript.text}`,
      },
    ],
  };
}

registerTool(
  "get-video-transcript",
  {
    description:
      "Get the transcript (文稿) of a bookmark's video, as reported by the download agent.",
    inputSchema: z.object(getVideoTranscriptInputSchema),
  },
  getVideoTranscriptHandler,
);
