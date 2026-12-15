// Local storage mode: videos are kept on the agent's own machine instead of
// being uploaded to object storage, and a small SQLite database records the
// mapping between every douyin video URL and the downloaded file.
//
//   <VIDEO_SAVE_DIR>/<awemeId>.mp4          the video files
//   <DATA_DIR>/local-videos.db              the url -> file mapping
//
// The mapping database uses node:sqlite (no extra dependency) and is keyed
// by the aweme id: douyin's short links and long links resolve to the same
// numeric id, so re-downloading the same video updates the same row.

import * as fs from "fs";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";

export interface LocalVideoMapping {
  url: string;
  awemeId: string;
  filePath: string;
  sizeBytes: number | null;
  durationSecs: number | null;
  downloadedAt: string;
}

export class LocalVideoStore {
  private readonly db: DatabaseSync;

  constructor(
    private readonly saveDir: string,
    mappingsDbPath: string,
  ) {
    fs.mkdirSync(saveDir, { recursive: true });
    fs.mkdirSync(path.dirname(mappingsDbPath), { recursive: true });
    this.db = new DatabaseSync(mappingsDbPath);
    this.db.exec(`CREATE TABLE IF NOT EXISTS video_mappings (
      aweme_id     TEXT PRIMARY KEY,
      url          TEXT NOT NULL,
      file_path    TEXT NOT NULL,
      size_bytes   INTEGER,
      duration_secs INTEGER,
      downloaded_at TEXT NOT NULL
    )`);
  }

  /**
   * Moves (or copies) the file into the save directory and records the
   * mapping. Returns the file's final path.
   */
  async save(
    tmpPath: string,
    url: string,
    awemeId: string,
    sizeBytes: number | null,
    durationSecs: number | null,
    opts?: { copy?: boolean },
  ): Promise<string> {
    const filePath = path.join(this.saveDir, `${awemeId}.mp4`);
    if (opts?.copy) {
      // The source belongs to another app (e.g. douyin_collect): copy it.
      await fs.promises.copyFile(tmpPath, filePath);
    } else {
      await this.moveIntoPlace(tmpPath, filePath);
    }
    this.db
      .prepare(
        `INSERT INTO video_mappings (aweme_id, url, file_path, size_bytes, duration_secs, downloaded_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(aweme_id) DO UPDATE SET
           url = excluded.url,
           file_path = excluded.file_path,
           size_bytes = excluded.size_bytes,
           duration_secs = excluded.duration_secs,
           downloaded_at = excluded.downloaded_at`,
      )
      .run(
        awemeId,
        url,
        filePath,
        sizeBytes,
        durationSecs,
        new Date().toISOString(),
      );
    return filePath;
  }

  /** Releases the SQLite handle (tests; the agent keeps it open forever). */
  close(): void {
    this.db.close();
  }

  /** The recorded file for an aweme id, if it still exists on disk. */
  lookup(awemeId: string): LocalVideoMapping | null {
    const row = this.db
      .prepare("SELECT * FROM video_mappings WHERE aweme_id = ?")
      .get(awemeId) as
      | {
          url: string;
          file_path: string;
          size_bytes: number | null;
          duration_secs: number | null;
          downloaded_at: string;
        }
      | undefined;
    if (!row || !fs.existsSync(row.file_path)) {
      return null;
    }
    return {
      url: row.url,
      awemeId,
      filePath: row.file_path,
      sizeBytes: row.size_bytes,
      durationSecs: row.duration_secs,
      downloadedAt: row.downloaded_at,
    };
  }

  /** rename(2) is instant on the same volume; copy across volumes. */
  private async moveIntoPlace(from: string, to: string): Promise<void> {
    try {
      await fs.promises.rename(from, to);
    } catch {
      await fs.promises.copyFile(from, to);
      await fs.promises.rm(from, { force: true });
    }
  }
}
