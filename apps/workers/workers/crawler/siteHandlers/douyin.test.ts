import { describe, expect, it, vi } from "vitest";

import type { CrawlContext } from "../common";
import type { TikHubClient } from "./tikhub";
import {
  extractAwemeId,
  findField,
  findPlayUrl,
  firstAddressUrl,
  isDouyinUrl,
  parseDouyinUrl,
  stripDouyinWatermark,
} from "./douyinUtils";
import { DouyinSiteHandler } from "./douyin";

describe("isDouyinUrl", () => {
  it("matches douyin and iesdouyin domains", () => {
    expect(
      isDouyinUrl("https://www.douyin.com/video/7251234567890123456"),
    ).toBe(true);
    expect(isDouyinUrl("https://v.douyin.com/21vrbWQIWXU/")).toBe(true);
    expect(isDouyinUrl("https://www.iesdouyin.com/share/video/x")).toBe(true);
  });

  it("rejects lookalike domains and other sites", () => {
    expect(isDouyinUrl("https://notdouyin.com/video/7251234567890123456")).toBe(
      false,
    );
    expect(isDouyinUrl("https://example.com/video/7251234567890123456")).toBe(
      false,
    );
    expect(isDouyinUrl("https://www.tiktok.com/@user/video/123")).toBe(false);
  });

  it("rejects malformed urls", () => {
    expect(isDouyinUrl("not a url")).toBe(false);
  });
});

describe("parseDouyinUrl", () => {
  it("parses a long video url", () => {
    expect(
      parseDouyinUrl("https://www.douyin.com/video/7251234567890123456"),
    ).toEqual({
      type: "video",
      awemeId: "7251234567890123456",
    });
  });

  it("parses a note url", () => {
    expect(
      parseDouyinUrl("https://www.douyin.com/note/7251234567890123456"),
    ).toEqual({
      type: "note",
      awemeId: "7251234567890123456",
    });
  });

  it("parses the short link of a share text", () => {
    expect(parseDouyinUrl("https://v.douyin.com/21vrbWQIWXU/")).toEqual({
      type: "share",
    });
  });

  it("ignores other kinds of douyin pages", () => {
    expect(
      parseDouyinUrl("https://www.douyin.com/user/MS4wLjABAAA"),
    ).toBeNull();
    expect(parseDouyinUrl("https://www.douyin.com/discover")).toBeNull();
  });

  it("ignores urls of other sites", () => {
    expect(
      parseDouyinUrl("https://example.com/video/7251234567890123456"),
    ).toBeNull();
  });
});

describe("extractAwemeId", () => {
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

  it("returns null when there is no id", () => {
    expect(extractAwemeId("https://www.douyin.com/discover")).toBeNull();
    expect(extractAwemeId("https://www.douyin.com/video/123")).toBeNull();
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

  it("leaves a watermark-free url alone", () => {
    expect(
      stripDouyinWatermark(
        "https://www.douyin.com/aweme/v1/play/?video_id=v0d00fg10000",
      ),
    ).toBe("https://www.douyin.com/aweme/v1/play/?video_id=v0d00fg10000");
  });
});

describe("findPlayUrl", () => {
  it("finds play_addr.url_list[0] in a nested tikhub payload", () => {
    const payload = {
      aweme_detail: {
        video: {
          play_addr: {
            url_list: [
              "https://www.douyin.com/aweme/v1/playwm/?video_id=v0d00fg10000",
            ],
          },
        },
      },
    };
    expect(findPlayUrl(payload)).toBe(
      "https://www.douyin.com/aweme/v1/playwm/?video_id=v0d00fg10000",
    );
  });

  it("returns null when there is no play_addr", () => {
    expect(findPlayUrl({ aweme_detail: { desc: "hi" } })).toBeNull();
  });
});

describe("findField", () => {
  it("finds a nested string field", () => {
    expect(findField({ a: { b: { desc: "标题" } } }, "desc")).toBe("标题");
  });

  it("ignores non-string values", () => {
    expect(findField({ desc: 42 }, "desc")).toBeNull();
  });
});

describe("firstAddressUrl", () => {
  it("returns the first url of the list", () => {
    expect(
      firstAddressUrl({ url_list: ["https://p.douyinpic.com/a.jpg", "x"] }),
    ).toBe("https://p.douyinpic.com/a.jpg");
  });

  it("returns null for a missing address", () => {
    expect(firstAddressUrl(undefined)).toBeNull();
    expect(firstAddressUrl({})).toBeNull();
  });
});

describe("DouyinSiteHandler", () => {
  const ctx = {
    url: "https://www.douyin.com/video/7251234567890123456",
    jobId: "job-1",
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    abortSignal: new AbortController().signal,
  } as unknown as CrawlContext;

  const awemeDetail = {
    aweme_id: "7251234567890123456",
    desc: "教你如何两分钟入睡",
    create_time: 1701146885,
    author: { nickname: "阿布档案" },
    video: {
      play_addr: {
        url_list: [
          "https://www.douyin.com/aweme/v1/playwm/?video_id=v0d00fg10000",
        ],
      },
      cover: { url_list: ["https://p.douyinpic.com/cover.jpg"] },
    },
  };

  it("fetches the metadata of a long video url", async () => {
    const get = vi.fn(async () => ({ aweme_detail: awemeDetail }));
    const handler = new DouyinSiteHandler({ get } as unknown as TikHubClient);

    const page = await handler.fetch(ctx);

    expect(get).toHaveBeenCalledWith(
      "/api/v1/douyin/web/fetch_one_video",
      { aweme_id: "7251234567890123456" },
      ctx.abortSignal,
    );
    expect(page.metadata.title).toBe("教你如何两分钟入睡");
    expect(page.metadata.author).toBe("阿布档案");
    expect(page.metadata.publisher).toBe("抖音");
    expect(page.metadata.image).toBe("https://p.douyinpic.com/cover.jpg");
    expect(page.metadata.datePublished).toBe("2023-11-28T04:48:05.000Z");
    expect(page.content).toContain("教你如何两分钟入睡");
  });

  it("matches douyin urls", () => {
    const handler = new DouyinSiteHandler({} as unknown as TikHubClient);
    expect(handler.matches(new URL("https://v.douyin.com/21vrbWQIWXU/"))).toBe(
      true,
    );
    expect(
      handler.matches(new URL("https://www.tiktok.com/@a/video/123")),
    ).toBe(false);
  });

  // Deleted or restricted videos still come back as a 200 with an empty
  // payload, which has to surface as a failure rather than an empty bookmark.
  it("fails when tikhub returns no video data", async () => {
    const get = vi.fn(async () => ({}));
    const handler = new DouyinSiteHandler({ get } as unknown as TikHubClient);

    await expect(handler.fetch(ctx)).rejects.toThrow("no video data");
  });

  it("fails on urls it can't parse", async () => {
    const get = vi.fn(async () => ({ aweme_detail: awemeDetail }));
    const handler = new DouyinSiteHandler({ get } as unknown as TikHubClient);

    await expect(
      handler.fetch({
        ...ctx,
        url: "https://www.douyin.com/user/abc",
      } as CrawlContext),
    ).rejects.toThrow("Not a Douyin URL");
    expect(get).not.toHaveBeenCalled();
  });
});
