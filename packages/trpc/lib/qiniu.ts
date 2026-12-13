// Signing of Qiniu Cloud (七牛云) private-bucket download URLs. External
// video agents store the downloaded videos in a private Kodo bucket and
// report the plain URL back; karakeep signs it on demand so that the browser
// can fetch the video without the bucket being public.
//
// Token format: <accessKey>:<urlsafe_base64(hmac_sha1(secretKey, signedUrl))>
// where signedUrl is the URL plus an `e=<unix deadline>` query parameter.
// See https://developer.qiniu.com/kodo/manual/1656/download-private.

import * as crypto from "crypto";

function urlsafeBase64(data: Buffer): string {
  return data.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * Adds a short-lived download token to a Qiniu object URL.
 */
export function qiniuSignedDownloadUrl(
  plainUrl: string,
  accessKey: string,
  secretKey: string,
  ttlSecs: number,
): string {
  const deadline = Math.floor(Date.now() / 1000) + ttlSecs;
  const signedUrl = `${plainUrl}${plainUrl.includes("?") ? "&" : "?"}e=${deadline}`;
  const sign = crypto.createHmac("sha1", secretKey).update(signedUrl).digest();
  return `${signedUrl}&token=${accessKey}:${urlsafeBase64(sign)}`;
}
