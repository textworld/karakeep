import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";

import { createMcpHandler } from "@modelcontextprotocol/server";

import { createMcpServer } from "./shared";

async function toWebRequest(req: IncomingMessage): Promise<Request> {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const v of value) {
        headers.append(key, v);
      }
    } else {
      headers.set(key, value);
    }
  }

  const method = req.method ?? "GET";
  const url = new URL(
    `http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`,
  );
  if (method === "GET" || method === "HEAD") {
    return new Request(url, { method, headers });
  }

  return new Request(url, {
    method,
    headers,
    body: Readable.toWeb(req) as ReadableStream,
    // Node requires this flag when a stream is used as the request body.
    duplex: "half",
  });
}

async function sendWebResponse(res: ServerResponse, response: Response) {
  res.statusCode = response.status;
  for (const [key, value] of response.headers) {
    if (key === "set-cookie") {
      res.setHeader("set-cookie", response.headers.getSetCookie());
    } else {
      res.setHeader(key, value);
    }
  }
  if (response.body) {
    Readable.fromWeb(
      response.body as import("node:stream/web").ReadableStream,
    ).pipe(res);
  } else {
    res.end();
  }
}

export function serveHttp(port: number, host: string) {
  const handler = createMcpHandler(() => createMcpServer());

  const server = createServer(async (req, res) => {
    try {
      const response = await handler.fetch(await toWebRequest(req));
      await sendWebResponse(res, response);
    } catch (e) {
      console.error("Failed to handle MCP request", e);
      if (!res.headersSent) {
        res.statusCode = 500;
      }
      res.end();
    }
  });

  server.on("error", (e) => {
    console.error("Failed to start the MCP HTTP server", e);
    process.exitCode = 1;
  });

  server.listen(port, host, () => {
    console.log(
      `Karakeep MCP server (HTTP) listening on http://${host}:${port}/mcp`,
    );
  });
}
