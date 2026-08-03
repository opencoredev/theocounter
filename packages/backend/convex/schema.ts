import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  videos: defineTable({
    videoId: v.string(),
    title: v.string(),
    publishedAt: v.number(),
    thumbnailUrl: v.string(),
    detectedAt: v.number(),
    // Absent on rows written before shorts were tracked; those are all
    // long-form, so treat a missing kind as "long".
    kind: v.optional(v.union(v.literal("long"), v.literal("short"))),
  })
    .index("by_publishedAt", ["publishedAt"])
    .index("by_videoId", ["videoId"])
    .index("by_kind_publishedAt", ["kind", "publishedAt"]),

  droughts: defineTable({
    startVideoId: v.string(),
    endVideoId: v.string(),
    startTime: v.number(),
    endTime: v.number(),
    durationMs: v.number(),
  })
    .index("by_durationMs", ["durationMs"])
    .index("by_endVideoId", ["endVideoId"]),

  subscribers: defineTable({
    email: v.string(),
    subscribedAt: v.number(),
    confirmed: v.optional(v.boolean()),
    confirmationToken: v.optional(v.string()),
    tokenExpiresAt: v.optional(v.number()),
  })
    .index("by_email", ["email"])
    .index("by_confirmationToken", ["confirmationToken"]),

  presence: defineTable({
    visitorId: v.string(),
    lastSeen: v.number(),
  })
    .index("by_visitorId", ["visitorId"])
    .index("by_lastSeen", ["lastSeen"]),

  transcripts: defineTable({
    videoId: v.string(),
    text: v.optional(v.string()),
    status: v.string(),
    processedAt: v.number(),
    // Retry bookkeeping for videos whose captions aren't available yet.
    // Without a backoff, caption-less videos are retried on every cron run
    // and starve everything behind them in the queue.
    attempts: v.optional(v.number()),
    nextAttemptAt: v.optional(v.number()),
  }).index("by_videoId", ["videoId"]),

  vocabWords: defineTable({
    word: v.string(),
    totalCount: v.number(),
    videoCount: v.number(),
    rank: v.optional(v.number()),
  })
    .index("by_word", ["word"])
    .index("by_totalCount", ["totalCount"])
    .searchIndex("search_word", { searchField: "word" }),

  vocabMeta: defineTable({
    totalChannelVideos: v.number(),
    totalVideosProcessed: v.number(),
    totalVideosWithTranscripts: v.number(),
    totalUniqueWords: v.number(),
    totalWordOccurrences: v.number(),
    lastUpdatedAt: v.number(),
    lastRankedAt: v.optional(v.number()),
    rankRefreshQueuedAt: v.optional(v.number()),
  }),
});
