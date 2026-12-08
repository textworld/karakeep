# Karakeep Video Agent

An external agent for [Karakeep](https://github.com/karakeep-app/karakeep) that
runs the whole Douyin (抖音) video pipeline on your own machine:

```
┌──────────────┐   分享链接    ┌──────────────────────────────┐
│ 抖音收藏 (v10) │ ──────────▶ │ Karakeep: 书签 + 爬虫元数据     │
└──────────────┘             │        + 下载任务 (pending)    │
                             └──────────────┬───────────────┘
                                            │ claim
                                            ▼
                             ┌──────────────────────────────┐
                             │ 本 agent: TikHub 解析无水印直链  │
                             │  → 下载视频 → 上传为资产         │
                             │  → ASR 转写文稿                 │
                             │  → 回传 assetId + 文稿          │
                             └──────────────────────────────┘
```

Karakeep itself never downloads videos: the crawler creates a **video download
task** for every Douyin link it bookmarks, and this agent claims those tasks
through the `/api/v1/videos` API (see the env var docs).

## What it does

1. **Favorites sync** (optional): with your Douyin web cookie, the agent
   periodically pulls your favorited videos through TikHub's
   `fetch_user_collection_videos` and creates a link bookmark in karakeep for
   every new one (karakeep dedups by URL, and the pagination cursor is
   persisted so runs are incremental).
2. **Task worker**: claims pending video download tasks, resolves the
   bookmark's URL to its `aweme_id`, asks TikHub for the video's metadata,
   downloads the **watermark-free** video (`playwm` → `play`), uploads it as a
   karakeep asset (attached to the bookmark as its video), transcribes it
   through an OpenAI-compatible ASR endpoint, and reports the asset id, size,
   duration and the transcript back to karakeep.
3. ASR failures never lose a video: the task is completed without a
   transcript.

## Usage

```bash
pnpm --filter @karakeep/video-agent run
```

### Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `KARAKEEP_API_ADDR` | yes | — | Your karakeep instance's address. |
| `KARAKEEP_API_KEY` | yes | — | An API key with the `videos` and `bookmarks` scopes (or full access). |
| `TIKHUB_API_KEY` | yes | — | TikHub key (the whole pipeline is billed there). |
| `TIKHUB_BASE_URL` | no | `https://api.tikhub.io` | Only for private TikHub mirrors. |
| `DOUYIN_COOKIE` | no | — | Your douyin.com web session cookie; enables the favorites sync loop. |
| `SYNC_INTERVAL_SEC` | no | `1800` | How often to pull the favorites. |
| `SYNC_PAGE_SIZE` | no | `20` | TikHub page size (1–50). |
| `SYNC_MAX_ITEMS_PER_RUN` | no | `100` | Cap on new bookmarks per sync run. |
| `TASK_POLL_INTERVAL_SEC` | no | `15` | How often to poll for claimable tasks. |
| `AGENT_ID` | no | pid | Identifier recorded on claimed tasks. |
| `OPENAI_API_KEY` | no | — | Enables ASR; without it videos are stored without a transcript. |
| `OPENAI_BASE_URL` | no | `https://api.openai.com/v1` | Any OpenAI-compatible server. |
| `ASR_MODEL` | no | `whisper-1` | The transcription model. |
| `ASR_LANGUAGE` | no | — | Hint the transcription language, e.g. `zh`. |
| `DATA_DIR` | no | `~/.local/share/karakeep-video-agent` | Where the sync cursor is kept. |
| `VIDEO_MAX_SIZE_MB` | no | `0` (unlimited) | Refuse to download videos over this size. |

### Copying your Douyin cookie

Log into douyin.com in your browser, open the dev tools' network tab, copy the
value of the `Cookie` header of any `www.douyin.com` request, and put it into
`DOUYIN_COOKIE`. If the sync starts failing with auth errors, the session
expired — copy it again.
