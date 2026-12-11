// Ad-hoc check: applies the agent's title/cover update to an existing bookmark.
import { loadConfig } from "../src/config";
import { KarakeepApi } from "../src/karakeep";
import { TikHubClient } from "../src/tikhub";
import { DOUYIN_USER_AGENT } from "../src/douyin";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const [bookmarkId, awemeId] = process.argv.slice(2);
if (!bookmarkId || !awemeId) {
  console.error(
    "usage: node --import tsx scripts/test-metadata.ts <bookmarkId> <awemeId>",
  );
  process.exit(1);
}
const config = loadConfig();
const karakeep = new KarakeepApi(
  config.KARAKEEP_API_ADDR,
  config.KARAKEEP_API_KEY,
);
const tikhub = new TikHubClient(
  config.TIKHUB_API_KEY!,
  config.TIKHUB_BASE_URL,
  config.TIKHUB_TIMEOUT_SEC * 1000,
);

const detail = await tikhub.get<{ aweme_detail?: AwemeDetail }>(
  "/api/v1/douyin/web/fetch_one_video",
  { aweme_id: awemeId },
);
const aweme = detail.aweme_detail;
console.log("desc:", aweme?.desc?.slice(0, 60));

if (aweme?.desc?.trim()) {
  await karakeep.updateBookmark(bookmarkId, {
    title: aweme.desc.trim().slice(0, 1000),
  });
  console.log("title updated");
}

const coverUrl =
  aweme?.video?.cover?.url_list?.[0] ??
  aweme?.video?.origin_cover?.url_list?.[0];
if (coverUrl) {
  const res = await fetch(coverUrl, {
    headers: {
      "User-Agent": DOUYIN_USER_AGENT,
      Referer: "https://www.douyin.com/",
    },
  });
  console.log("cover fetch:", res.status, res.headers.get("content-type"));
  const buf = Buffer.from(await res.arrayBuffer());
  const coverPath = path.join(os.tmpdir(), `cover-test-${awemeId}.jpeg`);
  await fs.promises.writeFile(coverPath, buf);
  const { assetId } = await karakeep.uploadAsset(
    coverPath,
    `${awemeId}-cover.jpeg`,
    "image/jpeg",
  );
  console.log("cover asset:", assetId, buf.length, "bytes");
  await karakeep.attachAsset(bookmarkId, assetId, "bannerImage");
  console.log("banner attached");
  await fs.promises.rm(coverPath, { force: true });
}

interface AwemeDetail {
  desc?: string;
  video?: {
    duration?: number;
    cover?: { url_list?: string[] };
    origin_cover?: { url_list?: string[] };
  };
}
