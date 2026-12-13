// Qiniu Cloud (七牛云) Kodo uploads for the agent. When the Qiniu
// credentials are configured, downloaded videos are uploaded to the bucket
// and reported back as an ossUrl instead of a karakeep asset, keeping the
// server's asset store free of the video bodies.
//
// No SDK dependency: the form upload is a signed multipart POST, which is
// all the Kodo upload API needs. The token is putPolicy JSON, urlsafe
// base64 encoded, HMAC-SHA1 signed with the secret key, and prefixed with
// the access key — see https://developer.qiniu.com/kodo/manual/1671/upload-token.

import * as crypto from "crypto";
import * as fs from "fs";

export interface QiniuConfig {
  accessKey: string;
  secretKey: string;
  bucket: string;
  /** z0 (华东浙江), z1, z2, na0, as0, cn-east-2. */
  region: string;
  /** The bucket's bound (or test) domain, e.g. https://cdn.example.com. */
  urlBase: string;
}

/** The public upload host per Kodo storage region. */
export function uploadHost(region: string): string {
  switch (region) {
    case "z0":
    case "huadong":
      return "upload.qiniup.com";
    case "z1":
    case "huabei":
      return "upload-z1.qiniup.com";
    case "z2":
    case "huanan":
      return "upload-z2.qiniup.com";
    case "na0":
      return "upload-na0.qiniup.com";
    case "as0":
      return "upload-as0.qiniup.com";
    case "cn-east-2":
      return "upload-cn-east-2.qiniup.com";
    default:
      throw new Error(`Unknown Qiniu region "${region}"`);
  }
}

function urlsafeBase64(data: Buffer): string {
  return data.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

export function buildUploadToken(
  config: QiniuConfig,
  key: string,
  deadlineSecs: number,
): string {
  const putPolicy = JSON.stringify({
    scope: `${config.bucket}:${key}`,
    deadline: deadlineSecs,
  });
  const encoded = urlsafeBase64(Buffer.from(putPolicy, "utf8"));
  const sign = crypto
    .createHmac("sha1", config.secretKey)
    .update(encoded)
    .digest();
  return `${config.accessKey}:${urlsafeBase64(sign)}:${encoded}`;
}

/** The public URL of an uploaded object. */
export function publicUrl(config: QiniuConfig, key: string): string {
  const base = config.urlBase.replace(/\/+$/, "");
  return `${base}/${key}`;
}

export class QiniuOss {
  constructor(private readonly config: QiniuConfig) {}

  /**
   * Uploads the file to the bucket under the key (overwriting any previous
   * object with the same key) and resolves to its public URL.
   */
  async upload(filePath: string, key: string): Promise<string> {
    const token = buildUploadToken(
      this.config,
      key,
      Math.floor(Date.now() / 1000) + 60 * 60,
    );
    const data = await fs.promises.readFile(filePath);
    const form = new FormData();
    form.append("token", token);
    form.append("key", key);
    form.append(
      "file",
      new Blob([new Uint8Array(data)], { type: "video/mp4" }),
      key.split("/").pop() ?? "video.mp4",
    );

    const response = await fetch(`https://${uploadHost(this.config.region)}/`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(15 * 60_000),
    });
    if (!response.ok) {
      throw new Error(
        `The Qiniu upload of ${key} responded with status ${response.status}: ${(await response.text()).slice(0, 500)}`,
      );
    }
    return publicUrl(this.config, key);
  }
}
