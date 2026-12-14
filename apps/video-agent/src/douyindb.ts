// The douyin_collect local database (the user's own douyin collection, see
// github.com/.../douyin_collect). When the agent is pointed at it through
// DOUYIN_COLLECT_DB, an aweme that was already collected there is resolved
// entirely from the local data: metadata, transcript and the video file
// (either a kept local file or the object in the collection's OSS bucket),
// skipping the TikHub round-trip entirely.

import * as crypto from "crypto";
import * as fs from "fs";
import { DatabaseSync } from "node:sqlite";

export interface DouyinCollectTranscript {
  provider: string;
  language: string | null;
  text: string;
  durationSecs: number | null;
}

export interface DouyinCollectRecord {
  title: string | null;
  description: string | null;
  durationSecs: number | null;
  /** The object key in the collection's OSS bucket, e.g. videos/<aweme>.mp4. */
  ossKey: string | null;
  /** A kept local file, when douyin_collect hasn't released it after upload. */
  localPath: string | null;
  transcript: DouyinCollectTranscript | null;
}

/** The collection's S3-compatible bucket credentials (from oss_settings). */
export interface DouyinCollectS3Config {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  /** Prepend to the recorded oss_url keys, e.g. "<bucket>/". */
  keyPrefix: string;
}

function parseTranscript(
  provider: unknown,
  language: unknown,
  text: unknown,
  segmentsJson: unknown,
  durationColumn: unknown,
): DouyinCollectTranscript | null {
  if (typeof text !== "string" || text.trim().length === 0) {
    return null;
  }
  // The segments column holds {"segments":[...],"duration":n} (or a bare
  // array); douyin_collect only fills the duration, not the segments.
  let durationSecs =
    typeof durationColumn === "number" && durationColumn > 0
      ? durationColumn
      : null;
  if (durationSecs === null && typeof segmentsJson === "string") {
    try {
      const parsed: unknown = JSON.parse(segmentsJson);
      const raw =
        typeof parsed === "object" && parsed !== null && "duration" in parsed
          ? (parsed as { duration: unknown }).duration
          : null;
      if (typeof raw === "number" && raw > 0) {
        durationSecs = raw;
      }
    } catch {
      // Unparseable json: the duration column is all we have.
    }
  }
  return {
    provider: typeof provider === "string" ? provider : "unknown",
    language:
      typeof language === "string" && language !== "auto" ? language : null,
    text: text.trim(),
    durationSecs,
  };
}

/**
 * Looks the aweme id up in the collection's database. The url column holds
 * the douyin link whose path ends with the aweme id, and all douyin ids are
 * the same length, so a substring match is exact.
 */
export function lookupAwemeCollectRecord(
  dbPath: string,
  awemeId: string,
): DouyinCollectRecord | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT b.title, b.description, b.duration AS bookmark_duration,
                b.oss_url, b.content_path, b.local_released,
                t.provider, t.language, t.text, t.segments, t.duration
           FROM bookmarks b
           LEFT JOIN transcripts t ON t.bookmark_id = b.id
          WHERE b.url LIKE '%' || ? || '%'
          ORDER BY b.id DESC
          LIMIT 1`,
      )
      .get(awemeId);
    if (!row) {
      return null;
    }
    let localPath: string | null = null;
    if (
      row.local_released === 0 &&
      typeof row.content_path === "string" &&
      fs.existsSync(row.content_path)
    ) {
      localPath = row.content_path;
    }
    return {
      title: typeof row.title === "string" ? row.title : null,
      description: typeof row.description === "string" ? row.description : null,
      durationSecs:
        typeof row.bookmark_duration === "number" && row.bookmark_duration > 0
          ? Math.round(row.bookmark_duration)
          : null,
      ossKey: typeof row.oss_url === "string" ? row.oss_url : null,
      localPath,
      transcript: parseTranscript(
        row.provider,
        row.language,
        row.text,
        row.segments,
        row.duration,
      ),
    };
  } finally {
    db.close();
  }
}

/**
 * The collection's S3 bucket credentials, from its oss_settings table.
 * Returns null when OSS isn't enabled there. DOUYIN_COLLECT_S3_* overrides
 * take precedence over the stored ones (e.g. when the stored key was
 * rotated away).
 */
export function getCollectS3Config(
  dbPath: string,
  overrides?: {
    accessKey?: string;
    secretKey?: string;
    keyPrefix?: string;
  },
): DouyinCollectS3Config | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT provider, endpoint_url, region, access_key, secret_key
           FROM oss_settings WHERE enabled = 1 LIMIT 1`,
      )
      .get();
    if (!row || row.provider !== "s3") {
      return null;
    }
    if (
      typeof row.endpoint_url !== "string" ||
      typeof row.access_key !== "string" ||
      typeof row.secret_key !== "string"
    ) {
      return null;
    }
    return {
      endpoint: row.endpoint_url,
      region: typeof row.region === "string" ? row.region : "us-east-1",
      accessKey: overrides?.accessKey ?? row.access_key,
      secretKey: overrides?.secretKey ?? row.secret_key,
      keyPrefix: overrides?.keyPrefix ?? "",
    };
  } finally {
    db.close();
  }
}

/**
 * A SigV4 presigned GET url for the S3-compatible endpoint. The douyin_collect
 * bucket is a Qiniu S3 endpoint with the bucket in the host name, so the
 * object path is simply /<key>.
 */
export function s3PresignedGetUrl(
  config: DouyinCollectS3Config,
  key: string,
  expiresSecs: number,
): string {
  const url = new URL(config.endpoint);
  const host = url.host;
  const canonicalUri = `/${key}`;

  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${config.region}/s3/aws4_request`;

  const query = new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${config.accessKey}/${credentialScope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expiresSecs),
    "X-Amz-SignedHeaders": "host",
  });
  const canonicalQuery = [...query.entries()]
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .sort()
    .join("&");

  const canonicalRequest = [
    "GET",
    canonicalUri,
    canonicalQuery,
    `host:${host}`,
    "",
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    crypto.createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");

  const hmac = (key: crypto.BinaryLike | crypto.KeyObject, data: string) =>
    crypto.createHmac("sha256", key).update(data).digest();
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${config.secretKey}`, dateStamp), config.region), "s3"),
    "aws4_request",
  );
  const signature = crypto
    .createHmac("sha256", signingKey)
    .update(stringToSign)
    .digest("hex");

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
