import { useQuery } from "@tanstack/react-query";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Separator } from "@/components/ui/separator";
import { useTranslation } from "@/lib/i18n/client";
import { useState } from "react";
import { ChevronRight } from "lucide-react";

import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";
import type { ZBookmark } from "@karakeep/shared/types/bookmarks";

export default function VideoTranscriptBox({
  bookmark,
  readOnly,
}: {
  bookmark: ZBookmark;
  readOnly?: boolean;
}) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(true);
  const bookmarkId = bookmark.id;

  const {
    data: transcript,
    isPending: isLoading,
    isError,
  } = useQuery({
    // A plain fetch: the transcript REST endpoint accepts the session cookie
    // like it accepts an agent's API key.
    queryKey: ["video-transcript", bookmarkId],
    queryFn: async () => {
      const res = await fetch(
        `/api/v1/videos/transcripts/${encodeURIComponent(bookmarkId)}`,
      );
      if (!res.ok) {
        throw new Error(`status ${res.status}`);
      }
      const body = await res.json();
      return body.transcript as {
        provider: string | null;
        language: string | null;
        text: string;
        durationSecs: number | null;
      } | null;
    },
    enabled: bookmark.content.type === BookmarkTypes.LINK,
    staleTime: 60 * 1000,
    retry: 2,
  });

  if (
    bookmark.content.type !== BookmarkTypes.LINK ||
    (!bookmark.content.videoAssetId &&
      !bookmark.content.hasOssVideo &&
      !bookmark.content.localVideoPath) ||
    isLoading
  ) {
    return null;
  }

  // A transcript is expected (the flag says an agent reported one, or the
  // video itself is an asset), so a load failure must be visible instead of
  // silently hiding the block.
  if (isError) {
    return (
      <>
        <Separator />
        <p className="text-xs text-muted-foreground">
          {t("preview.transcript_load_failed")}
        </p>
      </>
    );
  }

  if (!transcript || transcript.text.trim().length === 0) {
    return null;
  }

  const localFileName = bookmark.content.localVideoPath
    ? bookmark.content.localVideoPath.split(/[\\/]/).pop()
    : null;

  return (
    <>
      <Separator />
      {localFileName && (
        <p className="flex items-center gap-2 font-mono text-xs text-muted-foreground">
          {t("preview.local_video_file")}
          <span className="truncate">{localFileName}</span>
        </p>
      )}
      <Collapsible open={isOpen} onOpenChange={setIsOpen}>
        <CollapsibleTrigger
          disabled={readOnly}
          className="flex min-h-8 w-full items-center justify-between gap-2 rounded-md text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 max-sm:min-h-11 [@media(pointer:coarse)]:min-h-11"
        >
          <span className="flex items-center gap-2">
            {t("preview.transcript")}
            <span className="font-normal tabular-nums">
              {transcript.text.length}
            </span>
            {transcript.provider && (
              <span className="font-normal">({transcript.provider})</span>
            )}
          </span>
          <ChevronRight
            className={
              isOpen ? "rotate-90 transition-transform" : "transition-transform"
            }
          />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="max-h-96 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-relaxed text-muted-foreground">
            {transcript.text}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </>
  );
}
