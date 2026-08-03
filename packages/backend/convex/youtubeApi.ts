/**
 * Shared YouTube Data API helpers.
 *
 * A channel's uploads live in several auto-generated playlists that differ only
 * by prefix. `UULF…` holds long-form uploads and `UUSH…` holds Shorts, so a
 * poller that only reads `UULF…` never sees a Short at all. We read both and
 * tag each item, which lets the counter stay long-form-only while Shorts still
 * get tracked and fed to the transcript pipeline.
 */

export type VideoKind = "long" | "short";

export type FetchedVideo = {
  videoId: string;
  title: string;
  publishedAt: number;
  thumbnailUrl: string;
  kind: VideoKind;
};

const PLAYLIST_PREFIX: Record<VideoKind, string> = {
  long: "UULF",
  short: "UUSH",
};

export const VIDEO_KINDS: VideoKind[] = ["long", "short"];

export function uploadsPlaylistId(channelId: string, kind: VideoKind): string {
  return PLAYLIST_PREFIX[kind] + channelId.slice(2);
}

export function getChannelId(): string {
  return process.env.THEO_CHANNEL_ID ?? "UCbRP3c757lWg9M-U7TyEkXA";
}

type PlaylistItem = {
  snippet: {
    resourceId: { videoId: string };
    title: string;
    publishedAt: string;
    thumbnails?: {
      maxres?: { url: string };
      high?: { url: string };
      medium?: { url: string };
    };
  };
};

type PlaylistResponse = {
  items?: PlaylistItem[];
  nextPageToken?: string;
};

function toVideo(item: PlaylistItem, kind: VideoKind): FetchedVideo {
  const { snippet } = item;
  const videoId = snippet.resourceId.videoId;
  return {
    videoId,
    title: snippet.title,
    publishedAt: new Date(snippet.publishedAt).getTime(),
    // Shorts often have no maxres render, but hqdefault always exists.
    thumbnailUrl:
      snippet.thumbnails?.maxres?.url ??
      snippet.thumbnails?.high?.url ??
      snippet.thumbnails?.medium?.url ??
      `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    kind,
  };
}

/**
 * Read one uploads playlist. `maxPages` bounds pagination; the poller uses a
 * single small page while backfills walk the whole playlist.
 */
export async function fetchPlaylist(
  apiKey: string,
  channelId: string,
  kind: VideoKind,
  { pageSize = 50, maxPages = 1 }: { pageSize?: number; maxPages?: number } = {},
): Promise<FetchedVideo[]> {
  const playlistId = uploadsPlaylistId(channelId, kind);
  const videos: FetchedVideo[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    const url = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
    url.searchParams.set("part", "snippet");
    url.searchParams.set("playlistId", playlistId);
    url.searchParams.set("maxResults", String(pageSize));
    url.searchParams.set("key", apiKey);
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    const res = await fetch(url.toString());
    if (!res.ok) {
      // A missing Shorts playlist (404) just means the channel has none.
      if (res.status === 404) break;
      throw new Error(
        `YouTube API error for ${playlistId}: ${res.status} ${res.statusText}`,
      );
    }

    const data = (await res.json()) as PlaylistResponse;
    for (const item of data.items ?? []) videos.push(toVideo(item, kind));

    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }

  return videos;
}

/** Read every uploads playlist (long-form + Shorts) and merge the results. */
export async function fetchAllKinds(
  apiKey: string,
  channelId: string,
  opts: { pageSize?: number; maxPages?: number } = {},
): Promise<FetchedVideo[]> {
  const perKind = await Promise.all(
    VIDEO_KINDS.map((kind) => fetchPlaylist(apiKey, channelId, kind, opts)),
  );
  return perKind.flat();
}
