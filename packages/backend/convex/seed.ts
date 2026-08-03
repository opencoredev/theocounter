import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import { fetchAllKinds, getChannelId } from "./youtubeApi";

const INSERT_BATCH_SIZE = 100;

/**
 * Canonical backfill: walk both uploads playlists (long-form + Shorts), import
 * everything we're missing, tag legacy rows, then rebuild the drought history
 * from the complete long-form list.
 *
 * Safe to re-run — inserts are keyed on videoId and the drought rebuild is
 * derived entirely from the video table.
 */
type BackfillResult = {
  totalFetched: number;
  shortsFetched: number;
  videosAdded: number;
  videosTagged: number;
  longFormVideos: number;
  added: number;
  removed: number;
  total: number;
};

export const seedHistoricalVideos = action({
  args: { maxPages: v.optional(v.number()) },
  handler: async (ctx, { maxPages }): Promise<BackfillResult> => {
    const apiKey = process.env.YOUTUBE_API_KEY;
    if (!apiKey) throw new Error("YOUTUBE_API_KEY not set");

    const fetched = await fetchAllKinds(apiKey, getChannelId(), {
      pageSize: 50,
      maxPages: maxPages ?? 100,
    });

    let videosAdded = 0;
    for (let i = 0; i < fetched.length; i += INSERT_BATCH_SIZE) {
      videosAdded += await ctx.runMutation(internal.videos.bulkInsertVideos, {
        videos: fetched.slice(i, i + INSERT_BATCH_SIZE),
      });
    }

    // Tag pre-Shorts rows so the kind index covers the whole table.
    let tagged = 0;
    while (true) {
      const { patched } = await ctx.runMutation(
        internal.videos.backfillVideoKind,
        {},
      );
      tagged += patched;
      if (patched === 0) break;
    }

    const droughts = await ctx.runMutation(internal.videos.rebuildDroughts, {});

    const shortsFetched = fetched.filter((f) => f.kind === "short").length;
    console.info(
      `Backfill: ${fetched.length} fetched (${shortsFetched} shorts), ` +
        `${videosAdded} new, ${tagged} tagged, ` +
        `droughts ${droughts.added} added / ${droughts.removed} removed`,
    );

    return {
      totalFetched: fetched.length,
      shortsFetched,
      videosAdded,
      videosTagged: tagged,
      ...droughts,
    };
  },
});
