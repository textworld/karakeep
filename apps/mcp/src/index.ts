#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import "./assets.ts";
import "./bookmarks.ts";
import "./feedback.ts";
import "./highlights.ts";
import "./lists.ts";
import "./tags.ts";
import "./videos.ts";

import { serveHttp } from "./http";
import { createMcpServer } from "./shared";

const port = process.env.KARAKEEP_MCP_HTTP_PORT
  ? parseInt(process.env.KARAKEEP_MCP_HTTP_PORT, 10)
  : undefined;

if (port) {
  serveHttp(port, process.env.KARAKEEP_MCP_HTTP_HOST ?? "127.0.0.1");
} else {
  serveStdio(createMcpServer);
}
