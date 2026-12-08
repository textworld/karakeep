import { beforeEach, describe, expect, inject, it } from "vitest";

import { createKarakeepClient } from "@karakeep/sdk";

import { createTestUser } from "../../utils/api";
import { waitUntil } from "../../utils/general";

// "local" runs the crawler itself. "remote" has the remote sandbox (the
// sandbox service in docker-compose.yml) do the crawling, and can't reach the
// test site itself.
describe.each([
  { mode: "local", port: inject("karakeepPort") },
  { mode: "remote", port: inject("karakeepRemotePort") },
])("Video Download Task Tests ($mode)", ({ port }) => {
  if (!port) {
    throw new Error("Missing required environment variables");
  }

  let client: ReturnType<typeof createKarakeepClient>;
  let apiKey: string;

  beforeEach(async () => {
    apiKey = await createTestUser(undefined, String(port));
    client = createKarakeepClient({
      baseUrl: `http://localhost:${port}/api/v1/`,
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
    });
  });

  it("creates a pending video download task for a video link", async () => {
    // karakeep doesn't download videos itself: the crawler creates a task for
    // the external video agents to claim.
    const { data: bookmark } = await client.POST("/bookmarks", {
      body: {
        type: "link",
        url: "http://nginx:80/video.html",
      },
    });
    expect(bookmark?.id).toBeDefined();

    await waitUntil(
      async () => {
        const { data } = await client.GET("/videos/tasks", {
          params: { query: { bookmarkId: bookmark!.id, status: "pending" } },
        });
        return (data?.tasks.length ?? 0) > 0;
      },
      "Video download task is created",
      120000,
    );

    const { data: tasks } = await client.GET("/videos/tasks", {
      params: { query: { bookmarkId: bookmark!.id } },
    });
    expect(tasks?.tasks).toHaveLength(1);
    expect(tasks?.tasks[0].status).toBe("pending");
    expect(tasks?.tasks[0].url).toBe("http://nginx:80/video.html");

    // The claimed task carries everything the agent needs, and the agent can
    // complete it with the downloaded video.
    const { data: claimed } = await client.POST("/videos/tasks/claim", {
      body: { agentId: "e2e-test" },
    });
    expect(claimed?.task?.id).toBe(tasks!.tasks[0].id);
    const { data: completed } = await client.POST(
      "/videos/tasks/{taskId}/complete",
      {
        params: { path: { taskId: claimed!.task!.id } },
        body: {
          ossUrl: "https://oss.example.com/video.mp4",
          sizeBytes: 1,
        },
      },
    );
    expect(completed?.task.status).toBe("completed");

    // The claimed task is no longer handed out.
    const { data: after } = await client.GET("/videos/tasks", {
      params: { query: { bookmarkId: bookmark!.id, status: "pending" } },
    });
    expect(after?.tasks).toHaveLength(0);
  });
});
