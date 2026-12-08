import { describe, expect, it } from "vitest";

import {
  extractAwemeId,
  findPlayUrl,
  parseCollectionCursor,
  parseCollectionResponse,
  stripDouyinWatermark,
} from "./douyin";

describe("extractAwemeId", () => {
  it("extracts it from a long link", () => {
    expect(
      extractAwemeId("https://www.douyin.com/video/7251234567890123456"),
    ).toBe("7251234567890123456");
    expect(
      extractAwemeId("https://www.douyin.com/note/7251234567890123456/"),
    ).toBe("7251234567890123456");
  });

  it("extracts it from a redirect location", () => {
    expect(
      extractAwemeId(
        "https://www.iesdouyin.com/share/video/7251234567890123456/?region=CN",
      ),
    ).toBe("7251234567890123456");
  });

  it("extracts it from a bare last segment", () => {
    expect(
      extractAwemeId("https://www.douyin.com/share/7251234567890123456"),
    ).toBe("7251234567890123456");
  });

  it("returns null for short links and other urls", () => {
    expect(extractAwemeId("https://v.douyin.com/21vrbWQIWXU/")).toBeNull();
    expect(extractAwemeId("https://example.com/video/123")).toBeNull();
  });
});

describe("stripDouyinWatermark", () => {
  it("replaces playwm with play", () => {
    expect(
      stripDouyinWatermark(
        "https://www.douyin.com/aweme/v1/playwm/?video_id=v0d00fg10000",
      ),
    ).toBe("https://www.douyin.com/aweme/v1/play/?video_id=v0d00fg10000");
  });
});

describe("findPlayUrl", () => {
  it("finds play_addr.url_list[0] in a nested payload", () => {
    expect(
      findPlayUrl({
        aweme_detail: {
          video: {
            play_addr: { url_list: ["https://example.com/playwm/?video_id=x"] },
          },
        },
      }),
    ).toBe("https://example.com/playwm/?video_id=x");
  });

  it("returns null when there is no play_addr", () => {
    expect(findPlayUrl({})).toBeNull();
    expect(findPlayUrl(null)).toBeNull();
  });
});

describe("parseCollectionResponse", () => {
  const rawItem = {
    aweme_id: "7251234567890123456",
    desc: "视频标题",
    video: { duration: 123456 },
    share_info: { share_url: "https://v.douyin.com/abc/" },
  };

  it("normalizes the aweme list", () => {
    expect(parseCollectionResponse({ aweme_list: [rawItem] })).toEqual([
      {
        awemeId: "7251234567890123456",
        desc: "视频标题",
        url: "https://v.douyin.com/abc/",
        durationSecs: 123, // TikHub reports milliseconds
      },
    ]);
  });

  it("falls back to the long link when there's no share url", () => {
    expect(
      parseCollectionResponse({
        aweme_list: [{ ...rawItem, share_info: undefined }],
      })[0].url,
    ).toBe("https://www.douyin.com/video/7251234567890123456");
  });

  it("drops items without an id and dedupes", () => {
    expect(
      parseCollectionResponse({
        aweme_list: [rawItem, { desc: "no id" }, rawItem],
      }),
    ).toHaveLength(1);
  });

  it("returns an empty list for malformed payloads", () => {
    expect(parseCollectionResponse(null)).toEqual([]);
    expect(parseCollectionResponse({})).toEqual([]);
    expect(parseCollectionResponse({ aweme_list: "nope" })).toEqual([]);
  });
});

describe("parseCollectionCursor", () => {
  it("reads the cursor and has_more flag", () => {
    expect(parseCollectionCursor({ cursor: 42, has_more: 1 })).toEqual({
      cursor: 42,
      hasMore: true,
    });
    expect(parseCollectionCursor({ cursor: 42, has_more: 0 })).toEqual({
      cursor: 42,
      hasMore: false,
    });
  });

  it("defaults to zero when the payload is malformed", () => {
    expect(parseCollectionCursor(null)).toEqual({ cursor: 0, hasMore: false });
  });
});
