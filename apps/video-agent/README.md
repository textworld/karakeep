# Karakeep Video Agent

An external agent for [Karakeep](https://github.com/karakeep-app/karakeep) that
executes the Douyin (抖音) video pipeline on your own machine:

```
抖音链接书签 (浏览器/扩展/手动)
        │
        ▼
┌────────────────────────────────────┐
│ Karakeep: 爬虫补元数据              │
│           + 自动创建下载任务 (pending)│
└───────────────┬────────────────────┘
                │ agent 定时 claim
                ▼
┌────────────────────────────────────┐
│ 本 agent: TikHub 解析无水印直链       │
│  → 下载视频 → 上传为资产             │
│  → ASR 转写文稿                     │
│  → 回传 assetId + 文稿              │
└────────────────────────────────────┘
```

Karakeep itself never downloads videos: after a Douyin link is bookmarked and
crawled, karakeep creates a **video download task** for it. This agent
periodically polls the server for the pending tasks (i.e. the Douyin URLs that
haven't been processed yet) through the `/api/v1/videos` API, and executes the
whole pipeline for each one.

## What it does

For every claimed task the agent:

1. Resolves the bookmark's URL to Douyin's numeric `aweme_id` (long links are
   parsed locally, `v.douyin.com` short links are resolved by following the
   redirect chain).
2. Asks TikHub (`douyin/web/fetch_one_video`) for the video's metadata and
   downloads the **watermark-free** video (`playwm` → `play`).
3. Uploads the video through `POST /api/v1/assets`; karakeep attaches it to
   the bookmark as its video asset.
4. Transcribes the video through an OpenAI-compatible ASR endpoint and reports
   the asset id, size, duration and transcript (文稿) back to the task. ASR
   failures never lose a video: the task completes without a transcript.

## Usage

```bash
pnpm --filter @karakeep/video-agent run
```

### Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `KARAKEEP_API_ADDR` | yes | — | Your karakeep instance's address. |
| `KARAKEEP_API_KEY` | yes | — | An API key with the `videos` scope (or full access). |
| `TIKHUB_API_KEY` | yes | — | TikHub key (the resolution and download are billed there). |
| `TIKHUB_BASE_URL` | no | `https://api.tikhub.io` | Only for private TikHub mirrors. |
| `TIKHUB_TIMEOUT_SEC` | no | `60` | Per-request timeout for TikHub calls. |
| `TASK_POLL_INTERVAL_SEC` | no | `15` | How often to poll for claimable tasks. |
| `AGENT_ID` | no | pid | Identifier recorded on claimed tasks. |
| `OPENAI_API_KEY` | no | — | Enables ASR; without it videos are stored without a transcript. |
| `OPENAI_BASE_URL` | no | `https://api.openai.com/v1` | Any OpenAI-compatible server. |
| `ASR_MODEL` | no | `whisper-1` | The transcription model. |
| `ASR_LANGUAGE` | no | — | Hint the transcription language, e.g. `zh`. |
| `QWEN_ASR_SCRIPT` | no | — | Path to the local Qwen3-ASR checkout (or its `transcribe.py`); takes precedence over the OpenAI endpoint. |
| `QWEN_ASR_PYTHON` | no | `<script>/.venv/Scripts/python.exe` | The venv's python for the Qwen CLI. |
| `QWEN_ASR_MODEL_DIR` | no | — | Model directory for the Qwen CLI. |
| `QWEN_ASR_DEVICE` | no | — | Device for the Qwen CLI, e.g. `cuda:0`. |
| `QWEN_ASR_CHUNK_SEC` | no | `120` | Wav chunk length in seconds; smaller chunks keep the model's KV cache small on shared GPUs. |
| `QWEN_ASR_MAX_NEW_TOKENS` | no | `4096` | `--max-new-tokens` for the Qwen CLI. The CLI's own default of 512 truncates the transcript of every chunk. |
| `QINIU_ACCESS_KEY` | no | — | Qiniu Cloud (七牛云) access key. When the full Qiniu set is given, videos are uploaded to the bucket and reported as an `ossUrl` instead of a karakeep asset. |
| `QINIU_SECRET_KEY` | no | — | Qiniu secret key. |
| `QINIU_BUCKET` | no | — | The Kodo bucket's name (e.g. `karakeep-zwb`). |
| `QINIU_REGION` | no | `z0` | The bucket's storage region: `z0` (华东浙江), `z1`, `z2`, `na0`, `as0` or `cn-east-2`. |
| `QINIU_URL_BASE` | no | — | The bucket's bound (or 30-day test) domain, e.g. `https://cdn.example.com`; the reported `ossUrl` is built from it. |
| `VIDEO_SAVE_DIR` | no | — | Local storage mode: videos are kept on this machine under this directory instead of being uploaded anywhere, and a `url -> file` mapping is recorded in `<DATA_DIR>/local-videos.db` (SQLite, queryable). Takes priority over the Qiniu configuration; the reported `localPath` lands in the task record on the server. |
| `DOUYIN_COLLECT_DB` | no | — | Path to a [douyin_collect](https://github.com/) `douyin.db` database. When set, an aweme that was already collected there is resolved from the local data: its metadata and transcript come from the database (no TikHub call, no fresh ASR), and the video is re-used from the kept local file or fetched from the collection's S3 bucket. |
| `DOUYIN_COLLECT_S3_ACCESS_KEY` | no | — | Overrides the S3 access key stored in the collection's `oss_settings` (e.g. after a key rotation). |
| `DOUYIN_COLLECT_S3_SECRET_KEY` | no | — | Overrides the stored S3 secret key. |
| `DOUYIN_COLLECT_S3_KEY_PREFIX` | no | — | Prepended to the recorded `oss_url` keys, e.g. `textworld-sonic/`. |
| `DATA_DIR` | no | `~/.local/share/karakeep-video-agent` | Where the agent keeps its state. |
| `VIDEO_MAX_SIZE_MB` | no | `0` (unlimited) | Refuse to download videos over this size. |

## Prerequisite in karakeep

The tasks are created by the crawler when `CRAWLER_VIDEO_DOWNLOAD` is enabled:
every Douyin link that gets bookmarked (browser extension, share link, manual
paste) ends up as a pending video download task. Results are visible in
karakeep (video asset on the bookmark) and queryable through the MCP tools
(`get-video-transcript`, `list-video-tasks`).
