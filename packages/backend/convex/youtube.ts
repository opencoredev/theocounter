import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import {
  fetchAllKinds,
  getChannelId,
  type FetchedVideo,
} from "./youtubeApi";

const videoItemValidator = v.object({
  videoId: v.string(),
  title: v.string(),
  publishedAt: v.number(),
  thumbnailUrl: v.string(),
  kind: v.union(v.literal("long"), v.literal("short")),
});

export const fetchRecentVideos = internalAction({
  args: {},
  returns: v.array(videoItemValidator),
  handler: async (): Promise<FetchedVideo[]> => {
    const apiKey = process.env.YOUTUBE_API_KEY;

    if (!apiKey) {
      console.error("YOUTUBE_API_KEY not set");
      return [];
    }

    try {
      return await fetchAllKinds(apiKey, getChannelId(), { pageSize: 10 });
    } catch (err) {
      console.error("YouTube fetch error:", err);
      return [];
    }
  },
});

export const checkForNewVideo = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const recent: FetchedVideo[] = await ctx.runAction(
      internal.youtube.fetchRecentVideos,
    );
    if (recent.length === 0) return null;

    const existing = await ctx.runQuery(internal.videos.getAllVideoIds);
    const existingIds = new Set(existing.map((v) => v.videoId));

    const newVideos = recent
      .filter((v) => !existingIds.has(v.videoId))
      .sort((a, b) => a.publishedAt - b.publishedAt);

    if (newVideos.length === 0) return null;

    // Captured before inserting, so we can tell whether a new long-form upload
    // actually extends the timeline or is just a back-dated import.
    const latestStored = await ctx.runQuery(
      internal.videos.getLatestVideoInternal,
    );

    for (const video of newVideos) {
      await ctx.runMutation(internal.videos.insertVideo, video);

      // Shorts don't reset the counter, so they don't bound a drought either.
      if (video.kind !== "long") continue;

      const prev = await ctx.runQuery(internal.videos.getPreviousLongVideo, {
        publishedAt: video.publishedAt,
      });
      if (prev) {
        await ctx.runMutation(internal.videos.insertDrought, {
          startVideoId: prev.videoId,
          endVideoId: video.videoId,
          startTime: prev.publishedAt,
          endTime: video.publishedAt,
        });
      }
    }

    const newLongForm = newVideos.filter((video) => video.kind === "long");
    const latestNew = newLongForm[newLongForm.length - 1];

    // Only announce an upload that's genuinely the newest one — a back-dated
    // import shouldn't tell subscribers the drought is over.
    if (latestNew && (!latestStored || latestNew.publishedAt > latestStored.publishedAt)) {
      const prevForEmail =
        newLongForm.length > 1
          ? newLongForm[newLongForm.length - 2]
          : latestStored;

      if (prevForEmail) {
        try {
          await ctx.runAction(internal.emails.sendNewVideoBroadcast, {
            videoId: latestNew.videoId,
            title: latestNew.title,
            thumbnailUrl: latestNew.thumbnailUrl,
            droughtDurationMs:
              latestNew.publishedAt - prevForEmail.publishedAt,
          });
        } catch (err) {
          console.error("Broadcast failed (non-critical):", err);
        }
      }
    }

    console.info(
      `${newVideos.length} new upload(s) detected: ${newVideos
        .map((v) => `${v.title} [${v.kind}]`)
        .join(", ")}`,
    );

    // Schedule transcript processing for new videos (delay 2 min to let
    // YouTube generate auto-captions)
    await ctx.scheduler.runAfter(
      120_000,
      internal.vocab.processUnprocessedVideos,
    );

    return null;
  },
});
