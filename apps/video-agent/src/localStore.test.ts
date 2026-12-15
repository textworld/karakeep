import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { LocalVideoStore } from "./localStore";

let dataDir: string;
let saveDir: string;
let tmpVideo: string;
let store: LocalVideoStore;

beforeAll(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "karakeep-localstore-"));
  saveDir = path.join(dataDir, "videos");
  tmpVideo = path.join(dataDir, "dl.mp4");
  fs.writeFileSync(tmpVideo, "fake-video-bytes");
  store = new LocalVideoStore(saveDir, path.join(dataDir, "local-videos.db"));
});

afterAll(() => {
  store.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("LocalVideoStore", () => {
  test("moves the file into the save dir and records the mapping", async () => {
    const filePath = await store.save(
      tmpVideo,
      "https://www.douyin.com/video/7600000000000000001",
      "7600000000000000001",
      1234,
      62,
    );
    expect(filePath).toBe(path.join(saveDir, "7600000000000000001.mp4"));
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.existsSync(tmpVideo)).toBe(false); // moved

    const mapping = store.lookup("7600000000000000001");
    expect(mapping).toEqual({
      url: "https://www.douyin.com/video/7600000000000000001",
      awemeId: "7600000000000000001",
      filePath,
      sizeBytes: 1234,
      durationSecs: 62,
      downloadedAt: expect.any(String),
    });
  });

  test("re-downloading the same aweme updates the same row", async () => {
    const tmp = path.join(dataDir, "dl2.mp4");
    fs.writeFileSync(tmp, "newer-bytes");
    const filePath = await store.save(
      tmp,
      "https://v.douyin.com/shortlink",
      "7600000000000000001",
      999,
      63,
    );
    expect(filePath).toBe(path.join(saveDir, "7600000000000000001.mp4"));
    const mapping = store.lookup("7600000000000000001")!;
    expect(mapping.url).toBe("https://v.douyin.com/shortlink");
    expect(mapping.sizeBytes).toBe(999);
  });

  test("copy mode keeps the source file", async () => {
    const src = path.join(dataDir, "kept.mp4");
    fs.writeFileSync(src, "other-app-file");
    const filePath = await store.save(
      src,
      "https://www.douyin.com/video/7600000000000000002",
      "7600000000000000002",
      15,
      null,
      { copy: true },
    );
    expect(fs.existsSync(src)).toBe(true); // source kept
    expect(fs.existsSync(filePath)).toBe(true);
    expect(store.lookup("7600000000000000002")?.filePath).toBe(filePath);
  });

  test("lookup returns null for unknown awemes and missing files", () => {
    expect(store.lookup("7600000000000000999")).toBeNull();
  });
});
