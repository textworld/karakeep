import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import {
  getCollectS3Config,
  lookupAwemeCollectRecord,
  s3PresignedGetUrl,
} from "./douyindb";

const SCHEMA = `
CREATE TABLE bookmarks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT, title TEXT, description TEXT, image_url TEXT, duration REAL,
  content_path TEXT, oss_url TEXT, local_released INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE transcripts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bookmark_id INTEGER NOT NULL UNIQUE,
  provider TEXT NOT NULL, language TEXT DEFAULT 'auto', text TEXT NOT NULL,
  segments TEXT, duration REAL
);
CREATE TABLE oss_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  enabled INTEGER DEFAULT 1, provider TEXT, bucket TEXT, region TEXT,
  endpoint_url TEXT, access_key TEXT, secret_key TEXT
);
`;

let dbPath: string;
let keptFile: string;

beforeAll(() => {
  dbPath = path.join(os.tmpdir(), `karakeep-douyindb-test-${Date.now()}.db`);
  keptFile = path.join(os.tmpdir(), `karakeep-collect-kept-${Date.now()}.mp4`);
  fs.writeFileSync(keptFile, "x");

  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  db.prepare(
    `INSERT INTO bookmarks (id, url, title, description, duration, oss_url, content_path, local_released)
     VALUES (1, 'https://www.douyin.com/video/7600000000000000001', '一个标题', '视频描述文本', 62.5,
             'videos/7600000000000000001.mp4', NULL, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO transcripts (bookmark_id, provider, language, text, segments, duration)
     VALUES (1, 'qwen', 'Chinese', '这是文稿', '{"segments": [], "duration": 62.41}', 62.41)`,
  ).run();
  db.prepare(
    `INSERT INTO bookmarks (id, url, title, duration, content_path, local_released)
     VALUES (2, 'https://www.douyin.com/video/7600000000000000002', NULL, 5, ?, 0)`,
  ).run(keptFile);
  db.prepare(
    `INSERT INTO bookmarks (id, url, title, duration, content_path, local_released)
     VALUES (3, 'https://www.douyin.com/video/7600000000000000003', NULL, 5,
             '/Users/textworld/Downloads/gone.mp4', 0)`,
  ).run();
  db.prepare(
    `INSERT INTO oss_settings (enabled, provider, bucket, region, endpoint_url, access_key, secret_key)
     VALUES (1, 's3', 'collect-bucket', 'cn-east-1',
             'https://collect-bucket.s3.cn-east-1.qiniucs.com', 'test-ak', 'test-sk')`,
  ).run();
  db.close();
});

afterAll(() => {
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(keptFile, { force: true });
});

describe("lookupAwemeCollectRecord", () => {
  test("returns the record with its transcript", () => {
    const record = lookupAwemeCollectRecord(dbPath, "7600000000000000001");
    expect(record).not.toBeNull();
    expect(record!.description).toBe("视频描述文本");
    expect(record!.durationSecs).toBe(63); // rounded from 62.5
    expect(record!.ossKey).toBe("videos/7600000000000000001.mp4");
    expect(record!.localPath).toBeNull();
    expect(record!.transcript).toEqual({
      provider: "qwen",
      language: "Chinese",
      text: "这是文稿",
      durationSecs: 62.41, // from the segments json, when the column is null
    });
  });

  test("returns a kept local file only when it exists", () => {
    const record = lookupAwemeCollectRecord(dbPath, "7600000000000000002");
    expect(record!.localPath).toBe(keptFile);
    expect(record!.transcript).toBeNull();
  });

  test("ignores content paths that don't exist on this machine", () => {
    const record = lookupAwemeCollectRecord(dbPath, "7600000000000000003");
    expect(record!.localPath).toBeNull();
    expect(record!.ossKey).toBeNull();
  });

  test("returns null for an unknown aweme", () => {
    expect(lookupAwemeCollectRecord(dbPath, "7600000000000000999")).toBeNull();
  });
});

describe("getCollectS3Config", () => {
  test("reads the enabled s3 settings", () => {
    expect(getCollectS3Config(dbPath)).toEqual({
      endpoint: "https://collect-bucket.s3.cn-east-1.qiniucs.com",
      region: "cn-east-1",
      accessKey: "test-ak",
      secretKey: "test-sk",
      keyPrefix: "",
    });
  });

  test("applies the overrides", () => {
    const s3 = getCollectS3Config(dbPath, {
      accessKey: "override-ak",
      keyPrefix: "collect-bucket/",
    })!;
    expect(s3.accessKey).toBe("override-ak");
    expect(s3.keyPrefix).toBe("collect-bucket/");
  });
});

describe("s3PresignedGetUrl", () => {
  const config = {
    endpoint: "https://collect-bucket.s3.cn-east-1.qiniucs.com",
    region: "cn-east-1",
    accessKey: "test-ak",
    secretKey: "test-sk",
    keyPrefix: "",
  };

  test("presigns the object path with the expected parameters", () => {
    const url = new URL(s3PresignedGetUrl(config, "videos/1.mp4", 3600));
    expect(url.host).toBe("collect-bucket.s3.cn-east-1.qiniucs.com");
    expect(url.pathname).toBe("/videos/1.mp4");
    expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("X-Amz-Credential")).toMatch(
      /^test-ak\/\d{8}\/cn-east-1\/s3\/aws4_request$/,
    );
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });

  test("signs differently for different keys", () => {
    const a = s3PresignedGetUrl(config, "videos/1.mp4", 3600);
    const b = s3PresignedGetUrl(config, "videos/2.mp4", 3600);
    expect(new URL(a).searchParams.get("X-Amz-Signature")).not.toBe(
      new URL(b).searchParams.get("X-Amz-Signature"),
    );
  });
});
