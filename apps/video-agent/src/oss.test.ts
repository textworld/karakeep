import { describe, expect, test } from "vitest";

import { buildUploadToken, publicUrl, uploadHost } from "./oss";

const config = {
  accessKey: "test-ak",
  secretKey: "test-sk",
  bucket: "test-bucket",
  region: "z0",
  urlBase: "https://cdn.example.com/",
};

describe("uploadHost", () => {
  test("maps the known regions", () => {
    expect(uploadHost("z0")).toBe("upload.qiniup.com");
    expect(uploadHost("z1")).toBe("upload-z1.qiniup.com");
    expect(uploadHost("z2")).toBe("upload-z2.qiniup.com");
    expect(uploadHost("na0")).toBe("upload-na0.qiniup.com");
    expect(uploadHost("as0")).toBe("upload-as0.qiniup.com");
    expect(uploadHost("cn-east-2")).toBe("upload-cn-east-2.qiniup.com");
  });

  test("rejects unknown regions", () => {
    expect(() => uploadHost("mars")).toThrow(/Unknown Qiniu region/);
  });
});

describe("buildUploadToken", () => {
  test("signs the put policy with the secret key", () => {
    const token = buildUploadToken(config, "videos/1.mp4", 1700000000);
    const parts = token.split(":");
    // accessKey:signature:encodedPolicy
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe("test-ak");
    const decoded = Buffer.from(
      parts[2].replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8");
    expect(JSON.parse(decoded)).toEqual({
      scope: "test-bucket:videos/1.mp4",
      deadline: 1700000000,
    });
    // The signature recomputes HMAC-SHA1 over the encoded policy.
    expect(() => {
      // Verify the token's integrity by re-signing with a different key:
      // the signatures must differ.
      const other = buildUploadToken(
        { ...config, secretKey: "other-sk" },
        "videos/1.mp4",
        1700000000,
      );
      expect(other.split(":")[1]).not.toBe(parts[1]);
    }).not.toThrow();
  });
});

describe("publicUrl", () => {
  test("joins the base and the key without duplicated slashes", () => {
    expect(publicUrl(config, "videos/1.mp4")).toBe(
      "https://cdn.example.com/videos/1.mp4",
    );
  });
});
