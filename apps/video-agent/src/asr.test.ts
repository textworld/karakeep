import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, describe, expect, it } from "vitest";

import { buildChunkSegments, pendingChunkFiles } from "./asr";

describe("buildChunkSegments", () => {
  it("offsets each chunk by the previous chunks' durations", () => {
    const segments = buildChunkSegments(
      [
        { text: "first", durationSecs: 120 },
        { text: "second", durationSecs: 118 },
        { text: "third", durationSecs: 40 },
      ],
      120,
      278,
    );
    expect(segments).toEqual([
      { start: 0, end: 120, text: "first" },
      { start: 120, end: 238, text: "second" },
      { start: 238, end: 278, text: "third" },
    ]);
  });

  it("drops silent chunks but keeps their time span", () => {
    const segments = buildChunkSegments(
      [
        { text: "speech", durationSecs: 120 },
        { text: "  ", durationSecs: 120 },
        { text: "more speech", durationSecs: 60 },
      ],
      120,
      300,
    );
    expect(segments).toEqual([
      { start: 0, end: 120, text: "speech" },
      { start: 240, end: 300, text: "more speech" },
    ]);
  });

  it("falls back to the chunk length when a duration is missing", () => {
    const segments = buildChunkSegments(
      [{ text: "only" }, { text: "last", durationSecs: 30 }],
      120,
      150,
    );
    expect(segments).toEqual([
      { start: 0, end: 120, text: "only" },
      { start: 120, end: 150, text: "last" },
    ]);
  });
});

// The retry logic in runQwenCli re-runs exactly the chunks that produced no
// result json (transcribe.py skips per-file failures but still exits 0).
describe("pendingChunkFiles", () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-asr-test-"));

  afterEach(() => {
    fs.readdirSync(outDir).forEach((entry) =>
      fs.rmSync(path.join(outDir, entry), { force: true }),
    );
  });

  it("lists chunks whose json is missing, done chunks in order", async () => {
    fs.writeFileSync(
      path.join(outDir, "chunk_001.json"),
      JSON.stringify({ text: "done" }),
    );
    const pending = await pendingChunkFiles(
      [path.join(outDir, "chunk_001.wav"), path.join(outDir, "chunk_002.wav")],
      outDir,
    );
    expect(pending).toEqual([path.join(outDir, "chunk_002.wav")]);
  });

  it("treats an empty text as a valid (non-pending) result", async () => {
    fs.writeFileSync(
      path.join(outDir, "chunk_003.json"),
      JSON.stringify({ text: "" }),
    );
    const pending = await pendingChunkFiles(
      [path.join(outDir, "chunk_003.wav")],
      outDir,
    );
    expect(pending).toEqual([]);
  });
});
