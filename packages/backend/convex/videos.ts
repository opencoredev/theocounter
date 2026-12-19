import { internalMutation, internalQuery, query } from "./_generated/server";
import { v } from "convex/values";
import type { QueryInitializer } from "convex/server";
import type { DataModel, Doc } from "./_generated/dataModel";

/**
 * The counter and the drought history are long-form-only: Shorts are tracked
 * and displayed in their own section, but they don't reset the clock.
 *
 * Rows written before Shorts were tracked have no `kind`, and every one of
 * them is long-form, so "not a short" is the correct test rather than
 * `kind === "long"`.
 */
function longFormOnly(videos: QueryInitializer<DataModel["videos"]>) {
  return videos
    .withIndex("by_publishedAt")
    .filter((q) => q.neq(q.field("kind"), "short"));
}

export const getLatestVideo = query({
  handler: async (ctx) => {
    return await longFormOnly(ctx.db.query("videos")).order("desc").first();
  },
});


export const getDroughts = query({
  handler: async (ctx) => {
    return await ctx.db.query("droughts").order("desc").collect();
  },
});

export const getLatestVideoInternal = internalQuery({
  handler: async (ctx) => {
    return await longFormOnly(ctx.db.query("videos")).order("desc").first();
  },
});

/**
 * The stored long-form video immediately preceding `publishedAt`. Droughts are
 * chained off this rather than off "the newest video we have", so importing a
 * back-dated upload can't produce a negative-duration drought.
 */
export const getPreviousLongVideo = internalQuery({
  args: { publishedAt: v.number() },
  handler: async (ctx, { publishedAt }) => {
    return await ctx.db
      .query("videos")
      .withIndex("by_publishedAt", (q) => q.lt("publishedAt", publishedAt))
      .filter((q) => q.neq(q.field("kind"), "short"))
      .order("desc")
      .first();
  },
});

export const insertVideo = internalMutation({
  args: {
    videoId: v.string(),
    title: v.string(),
    publishedAt: v.number(),
    thumbnailUrl: v.string(),
    kind: v.optional(v.union(v.literal("long"), v.literal("short"))),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("videos")
      .withIndex("by_videoId", (q) => q.eq("videoId", args.videoId))
      .first();
    if (existing) {
      // Older rows predate the kind field; fill it in when we learn it.
      if (args.kind && existing.kind !== args.kind) {
        await ctx.db.patch(existing._id, { kind: args.kind });
      }
      return;
    }
    // Read neighbors before inserting. An equal timestamp sorts before the
    // new row by creation time, just as it does in rebuildDroughts.
    if (args.kind !== "short") {
      const previous = await ctx.db
        .query("videos")
        .withIndex("by_publishedAt", (q) => q.lte("publishedAt", args.publishedAt))
        .filter((q) => q.neq(q.field("kind"), "short"))
        .order("desc")
        .first();
      const next = await ctx.db
        .query("videos")
        .withIndex("by_publishedAt", (q) => q.gt("publishedAt", args.publishedAt))
        .filter((q) => q.neq(q.field("kind"), "short"))
        .first();

      if (previous) {
        await ctx.db.insert("droughts", {
          startVideoId: previous.videoId,
          endVideoId: args.videoId,
          startTime: previous.publishedAt,
          endTime: args.publishedAt,
          durationMs: args.publishedAt - previous.publishedAt,
        });
      }
      if (next) {
        const spanning = await ctx.db
          .query("droughts")
          .withIndex("by_endVideoId", (q) => q.eq("endVideoId", next.videoId))
          .first();
        const interval = {
          startVideoId: args.videoId,
          endVideoId: next.videoId,
          startTime: args.publishedAt,
          endTime: next.publishedAt,
          durationMs: next.publishedAt - args.publishedAt,
        };
        if (spanning) await ctx.db.patch(spanning._id, interval);
        else await ctx.db.insert("droughts", interval);
      }
    }

    await ctx.db.insert("videos", {
      ...args,
      kind: args.kind ?? "long",
      detectedAt: Date.now(),
    });
  },
});

export const insertDrought = internalMutation({
  args: {
    startVideoId: v.string(),
    endVideoId: v.string(),
    startTime: v.number(),
    endTime: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("droughts")
      .withIndex("by_endVideoId", (q) => q.eq("endVideoId", args.endVideoId))
      .first();
    if (existing) return;
    await ctx.db.insert("droughts", {
      ...args,
      durationMs: args.endTime - args.startTime,
    });
  },
});

export const getLatestVideos = query({
  handler: async (ctx) => {
    return await longFormOnly(ctx.db.query("videos")).order("desc").take(3);
  },
});

export const getLatestShorts = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    return await ctx.db
      .query("videos")
      .withIndex("by_kind_publishedAt", (q) => q.eq("kind", "short"))
      .order("desc")
      .take(limit ?? 4);
  },
});

export const seedInitialData = internalMutation({
  args: {
    videoId: v.string(),
    title: v.string(),
    publishedAt: v.number(),
    thumbnailUrl: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("videos").first();
    if (existing) return { skipped: true };

    await ctx.db.insert("videos", {
      videoId: args.videoId,
      title: args.title,
      publishedAt: args.publishedAt,
      thumbnailUrl: args.thumbnailUrl,
      detectedAt: Date.now(),
    });
    return { inserted: true };
  },
});

export const bulkInsertVideos = internalMutation({
  args: {
    videos: v.array(
      v.object({
        videoId: v.string(),
        title: v.string(),
        publishedAt: v.number(),
        thumbnailUrl: v.string(),
        kind: v.optional(v.union(v.literal("long"), v.literal("short"))),
      }),
    ),
  },
  handler: async (ctx, { videos }) => {
    let inserted = 0;
    for (const video of videos) {
      const existing = await ctx.db
        .query("videos")
        .withIndex("by_videoId", (q) => q.eq("videoId", video.videoId))
        .first();
      if (existing) {
        if (video.kind && existing.kind !== video.kind) {
          await ctx.db.patch(existing._id, { kind: video.kind });
        }
        continue;
      }
      await ctx.db.insert("videos", {
        ...video,
        kind: video.kind ?? "long",
        detectedAt: Date.now(),
      });
      inserted++;
    }
    return inserted;
  },
});

export const getAllVideoIds = internalQuery({
  handler: async (ctx) => {
    const videos = await ctx.db.query("videos").collect();
    return videos.map((v) => ({ videoId: v.videoId }));
  },
});

export const getAllVideosSorted = internalQuery({
  handler: async (ctx) => {
    return await longFormOnly(ctx.db.query("videos")).order("asc").collect();
  },
});

/**
 * Tag pre-Shorts rows as long-form so `by_kind_publishedAt` covers the whole
 * table. Runs in bounded batches; returns how many rows still need tagging.
 */
export const backfillVideoKind = internalMutation({
  args: { batchSize: v.optional(v.number()) },
  handler: async (ctx, { batchSize }) => {
    const untagged = await ctx.db
      .query("videos")
      .withIndex("by_kind_publishedAt", (q) => q.eq("kind", undefined))
      .take(batchSize ?? 500);

    for (const video of untagged) {
      await ctx.db.patch(video._id, { kind: "long" });
    }

    return { patched: untagged.length };
  },
});

/**
 * Rebuild the droughts table from the long-form video list: every consecutive
 * pair should have exactly one drought, and nothing else should exist. Droughts
 * were only ever written for videos the poller saw live, so most of the
 * backfilled history had no drought at all.
 */
export const rebuildDroughts = internalMutation({
  args: {},
  handler: async (ctx) => {
    const videos = await longFormOnly(ctx.db.query("videos"))
      .order("asc")
      .collect();

    const expected = new Map<
      string,
      { start: Doc<"videos">; end: Doc<"videos"> }
    >();
    for (let i = 0; i < videos.length - 1; i++) {
      expected.set(`${videos[i].videoId}:${videos[i + 1].videoId}`, {
        start: videos[i],
        end: videos[i + 1],
      });
    }

    let removed = 0;
    const seen = new Set<string>();
    for (const drought of await ctx.db.query("droughts").collect()) {
      const key = `${drought.startVideoId}:${drought.endVideoId}`;
      // Drop droughts that span a video we've since imported, plus any
      // duplicates of a pair we've already kept.
      if (!expected.has(key) || seen.has(key)) {
        await ctx.db.delete(drought._id);
        removed++;
        continue;
      }
      seen.add(key);
    }

    let added = 0;
    for (const [key, { start, end }] of expected) {
      if (seen.has(key)) continue;
      await ctx.db.insert("droughts", {
        startVideoId: start.videoId,
        endVideoId: end.videoId,
        startTime: start.publishedAt,
        endTime: end.publishedAt,
        durationMs: end.publishedAt - start.publishedAt,
      });
      added++;
    }

    return { longFormVideos: videos.length, added, removed, total: expected.size };
  },
});

export const getAllDroughtPairs = internalQuery({
  handler: async (ctx) => {
    const droughts = await ctx.db.query("droughts").collect();
    return droughts.map((d) => ({
      startVideoId: d.startVideoId,
      endVideoId: d.endVideoId,
    }));
  },
});
