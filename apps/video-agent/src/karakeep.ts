// Karakeep API access for the agent. The JSON endpoints go through the
// generated SDK client; the asset upload (multipart) is a plain fetch,
// because openapi-fetch can't carry a FormData body with the shared
// "Content-Type: application/json" header.

import * as fs from "fs";

import { createKarakeepClient } from "@karakeep/sdk";

export interface VideoTask {
  id: string;
  bookmarkId: string;
  url: string;
  awemeId: string | null;
  status: string;
  agentId: string | null;
  error: string | null;
  ossUrl: string | null;
  assetId: string | null;
  sizeBytes: number | null;
  durationSecs: number | null;
}

export interface TranscriptInput {
  provider?: string;
  language?: string;
  text: string;
  segments?: { start: number; end: number; text: string }[];
  durationSecs?: number;
}

export class KarakeepApi {
  private readonly client;

  constructor(
    private readonly apiAddr: string,
    private readonly apiKey: string,
  ) {
    this.client = createKarakeepClient({
      baseUrl: `${apiAddr}/api/v1`,
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
    });
  }

  /** Atomically claims the oldest pending video download task, or null. */
  async claimTask(agentId: string): Promise<VideoTask | null> {
    const res = await this.client.POST("/videos/tasks/claim", {
      body: { agentId },
    });
    if (!res.data) {
      throw new Error(
        `Failed to claim a video download task: ${JSON.stringify(res.error)}`,
      );
    }
    return res.data.task;
  }

  async completeTask(
    taskId: string,
    result: {
      assetId?: string;
      ossUrl?: string;
      localPath?: string;
      cdnUrl?: string;
      sizeBytes?: number;
      durationSecs?: number;
      transcript?: TranscriptInput;
    },
  ): Promise<void> {
    const res = await this.client.POST("/videos/tasks/{taskId}/complete", {
      params: { path: { taskId } },
      body: result,
    });
    if (!res.data) {
      throw new Error(
        `Failed to complete the task ${taskId}: ${JSON.stringify(res.error)}`,
      );
    }
  }

  async failTask(taskId: string, error: string): Promise<void> {
    const res = await this.client.POST("/videos/tasks/{taskId}/fail", {
      params: { path: { taskId } },
      body: { error },
    });
    if (!res.data) {
      throw new Error(
        `Failed to report the task ${taskId} as failed: ${JSON.stringify(res.error)}`,
      );
    }
  }

  async updateBookmark(
    bookmarkId: string,
    fields: { title?: string },
  ): Promise<void> {
    const res = await this.client.PATCH("/bookmarks/{bookmarkId}", {
      params: { path: { bookmarkId } },
      body: fields,
    });
    if (!res.data) {
      throw new Error(
        `Failed to update the bookmark ${bookmarkId}: ${JSON.stringify(res.error)}`,
      );
    }
  }

  async getBookmark(bookmarkId: string) {
    const res = await this.client.GET("/bookmarks/{bookmarkId}", {
      params: { path: { bookmarkId } },
    });
    if (!res.data) {
      throw new Error(
        `Failed to get the bookmark ${bookmarkId}: ${JSON.stringify(res.error)}`,
      );
    }
    return res.data;
  }

  async detachAsset(bookmarkId: string, assetId: string): Promise<void> {
    const res = await this.client.DELETE(
      "/bookmarks/{bookmarkId}/assets/{assetId}",
      {
        params: { path: { bookmarkId, assetId } },
      },
    );
    if (res.error) {
      throw new Error(
        `Failed to detach the asset ${assetId} from the bookmark ${bookmarkId}: ${JSON.stringify(res.error)}`,
      );
    }
  }

  async attachAsset(
    bookmarkId: string,
    assetId: string,
    assetType: "bannerImage",
  ): Promise<void> {
    const res = await this.client.POST("/bookmarks/{bookmarkId}/assets", {
      params: { path: { bookmarkId } },
      // The server maps "bannerImage" to its LINK_BANNER_IMAGE asset type.
      body: { id: assetId, assetType },
    });
    if (!res.data) {
      throw new Error(
        `Failed to attach the asset ${assetId} to the bookmark ${bookmarkId}: ${JSON.stringify(res.error)}`,
      );
    }
  }

  /**
   * Uploads a file as a karakeep asset and returns its asset id (and size).
   * Attach it to a bookmark by completing the task with the returned id.
   */
  async uploadAsset(
    filePath: string,
    fileName: string,
    contentType: string,
  ): Promise<{ assetId: string; size: number }> {
    const stat = await fs.promises.stat(filePath);
    const form = new FormData();
    const data = await fs.promises.readFile(filePath);
    form.append(
      "file",
      new Blob([new Uint8Array(data)], { type: contentType }),
      fileName,
    );

    const response = await fetch(`${this.apiAddr}/api/v1/assets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
    });
    if (!response.ok) {
      throw new Error(
        `Failed to upload the asset ${fileName} (status ${response.status}): ${await response.text()}`,
      );
    }
    const body = (await response.json()) as { assetId?: string; size?: number };
    if (!body.assetId) {
      throw new Error(
        `The asset upload of ${fileName} returned no asset id: ${JSON.stringify(body)}`,
      );
    }
    return { assetId: body.assetId, size: body.size ?? stat.size };
  }
}
