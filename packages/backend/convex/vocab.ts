import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import { paginationOptsValidator } from "convex/server";

// ============================================================
// STOP WORDS — only basic structural words; filler words like
// "like", "just", "right", "actually" are kept intentionally
// because they're the interesting part of Theo's speech patterns
// ============================================================

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "in",
  "on",
  "at",
  "to",
  "for",
  "of",
  "with",
  "by",
  "from",
  "as",
  "into",
  "about",
  "between",
  "through",
  "during",
  "above",
  "below",
  "up",
  "down",
  "out",
  "off",
  "over",
  "under",
  "i",
  "me",
  "my",
  "mine",
  "myself",
  "we",
  "us",
  "our",
  "ours",
  "ourselves",
  "you",
  "your",
  "yours",
  "yourself",
  "yourselves",
  "he",
  "him",
  "his",
  "himself",
  "she",
  "her",
  "hers",
  "herself",
  "it",
  "its",
  "itself",
  "they",
  "them",
  "their",
  "theirs",
  "themselves",
  "am",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "having",
  "do",
  "does",
  "did",
  "doing",
  "will",
  "would",
  "could",
  "should",
  "can",
  "may",
  "might",
  "shall",
  "must",
  "this",
  "that",
  "these",
  "those",
  "what",
  "which",
  "who",
  "whom",
  "whose",
  "where",
  "when",
  "how",
  "why",
  "not",
  "no",
  "nor",
  "if",
  "than",
  "because",
  "while",
  "although",
]);

const SEARCH_RESULT_LIMIT = 50;
const SEARCH_CANDIDATE_LIMIT = 200;
const RANK_BATCH_SIZE = 500;
const RANK_REFRESH_DEBOUNCE_MS = 60_000;
// A refresh rewrites the rank of every word, so during a bulk import it
// collides with the ingests that keep re-triggering it. Ranks are only a
// display ordering — letting them settle for a few minutes after the last
// refresh costs nothing and keeps the two out of each other's way.
const RANK_REFRESH_MIN_INTERVAL_MS = 10 * 60_000;

type RankRefreshBatchResult = {
  continueCursor: string;
  isDone: boolean;
  nextOffset: number;
};

async function scheduleRankRefreshIfNeeded(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
): Promise<void> {
  const meta = await ctx.db.query("vocabMeta").first();
  const now = Date.now();

  // Already queued.
  if (
    meta?.rankRefreshQueuedAt !== undefined &&
    meta.rankRefreshQueuedAt > now - RANK_REFRESH_DEBOUNCE_MS
  ) {
    return;
  }

  // Ranked recently enough.
  if (
    meta?.lastRankedAt !== undefined &&
    meta.lastRankedAt > now - RANK_REFRESH_MIN_INTERVAL_MS
  ) {
    return;
  }

  if (meta) {
    await ctx.db.patch(meta._id, { rankRefreshQueuedAt: now });
  }

  await ctx.scheduler.runAfter(0, internal.vocab.refreshVocabRanks, {});
}

const BATCH_SIZE = 10;
const WORD_BATCH_SIZE = 500;

// Delay before each retry of a video whose captions weren't available.
// Running out of entries means we stop retrying that video.
const TRANSCRIPT_BACKOFF_MS = [
  5 * 60_000, // 5 min — auto-captions usually land shortly after upload
  30 * 60_000,
  2 * 60 * 60_000,
  12 * 60 * 60_000,
  24 * 60 * 60_000,
];

// ============================================================
// HELPERS
// ============================================================

function processWords(text: string): Map<string, number> {
  const words = text
    .toLowerCase()
    .replace(/\[.*?\]/g, " ")
    .replace(/[^a-z'\s]/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^'+|'+$/g, ""))
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));

  const counts = new Map<string, number>();
  for (const word of words) {
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  return counts;
}

// Uses YouTube's InnerTube API with Android client context to get caption
// track URLs, then fetches + parses the transcript XML.
const INNERTUBE_URL =
  "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const ANDROID_VERSION = "20.10.38";
const ANDROID_UA = `com.google.android.youtube/${ANDROID_VERSION} (Linux; U; Android 14)`;
const WEB_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/85.0.4183.83 Safari/537.36,gzip(gfe)";

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec) =>
      String.fromCodePoint(parseInt(dec, 10)),
    );
}

function parseTranscriptXml(xml: string): string | null {
  const texts: string[] = [];

  // Try new format: <p t="offset" d="duration"><s>text</s></p>
  const pRegex = /<p\s+t="\d+"\s+d="\d+"[^>]*>([\s\S]*?)<\/p>/g;
  let match;
  while ((match = pRegex.exec(xml)) !== null) {
    const inner = match[1];
    let text = "";
    const sRegex = /<s[^>]*>([^<]*)<\/s>/g;
    let sMatch;
    while ((sMatch = sRegex.exec(inner)) !== null) {
      text += sMatch[1];
    }
    if (!text) text = inner.replace(/<[^>]+>/g, "");
    text = decodeEntities(text).trim();
    if (text) texts.push(text);
  }

  // Fallback: <text start="..." dur="...">content</text>
  if (texts.length === 0) {
    const textRegex = /<text[^>]*>([\s\S]*?)<\/text>/g;
    while ((match = textRegex.exec(xml)) !== null) {
      const text = decodeEntities(match[1]).replace(/\n/g, " ").trim();
      if (text) texts.push(text);
    }
  }

  return texts.length > 0 ? texts.join(" ") : null;
}

async function fetchTranscriptText(
  videoId: string,
): Promise<string | null> {
  // Strategy 0: Use the proxy API route on Vercel (avoids cloud IP blocking)
  const proxyUrl = process.env.TRANSCRIPT_PROXY_URL;
  if (proxyUrl) {
    try {
      const res = await fetch(
        `${proxyUrl}/api/fetch-transcript/${videoId}`,
      );
      if (res.ok) {
        const data = (await res.json()) as { text?: string };
        if (data.text) return data.text;
      } else if (res.status !== 404) {
        console.warn(`Proxy returned ${res.status} for ${videoId}`);
      }
    } catch (err) {
      console.warn(`Proxy fetch failed for ${videoId}:`, err);
    }
  }

  // Strategy 1: InnerTube API with Android client (bypasses bot detection)
  try {
    const res = await fetch(INNERTUBE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": ANDROID_UA,
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: "ANDROID",
            clientVersion: ANDROID_VERSION,
          },
        },
        videoId,
      }),
    });

    if (res.ok) {
      const data = (await res.json()) as {
        playabilityStatus?: { status?: string; reason?: string };
        captions?: {
          playerCaptionsTracklistRenderer?: {
            captionTracks?: Array<{
              baseUrl: string;
              languageCode: string;
            }>;
          };
        };
      };

      const tracks =
        data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (!tracks || tracks.length === 0) {
        console.warn(
          `InnerTube: no tracks for ${videoId} (status: ${data?.playabilityStatus?.status}, reason: ${data?.playabilityStatus?.reason ?? "none"})`,
        );
      }
      if (tracks && tracks.length > 0) {
        const track =
          tracks.find((t) => t.languageCode === "en") ??
          tracks.find((t) => t.languageCode?.startsWith("en")) ??
          tracks[0];

        if (track?.baseUrl) {
          const transcriptRes = await fetch(track.baseUrl, {
            headers: { "User-Agent": WEB_UA },
          });
          if (transcriptRes.ok) {
            const xml = await transcriptRes.text();
            const text = parseTranscriptXml(xml);
            if (text) return text;
          }
        }
      }
    }
  } catch (err) {
    console.warn(`InnerTube failed for ${videoId}, trying web fallback`);
  }

  // Strategy 2: Web page scraping fallback
  try {
    const pageRes = await fetch(
      `https://www.youtube.com/watch?v=${videoId}`,
      {
        headers: {
          "Accept-Language": "en-US,en;q=0.9",
          "User-Agent": WEB_UA,
        },
      },
    );
    if (!pageRes.ok) return null;
    const html = await pageRes.text();

    if (html.includes('class="g-recaptcha"')) return null;

    // Parse ytInitialPlayerResponse
    const marker = "var ytInitialPlayerResponse = ";
    const start = html.indexOf(marker);
    if (start === -1) return null;

    const jsonStart = start + marker.length;
    let depth = 0;
    let end = jsonStart;
    for (let i = jsonStart; i < html.length; i++) {
      if (html[i] === "{") depth++;
      else if (html[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }

    const playerResponse = JSON.parse(html.slice(jsonStart, end)) as {
      captions?: {
        playerCaptionsTracklistRenderer?: {
          captionTracks?: Array<{
            baseUrl: string;
            languageCode: string;
          }>;
        };
      };
    };

    const tracks =
      playerResponse?.captions?.playerCaptionsTracklistRenderer
        ?.captionTracks;
    if (!tracks || tracks.length === 0) return null;

    const track =
      tracks.find((t) => t.languageCode === "en") ??
      tracks.find((t) => t.languageCode?.startsWith("en")) ??
      tracks[0];
    if (!track?.baseUrl) return null;

    const transcriptRes = await fetch(track.baseUrl, {
      headers: { "User-Agent": WEB_UA },
    });
    if (!transcriptRes.ok) return null;
    return parseTranscriptXml(await transcriptRes.text());
  } catch (err) {
    console.error(`Transcript fetch failed for ${videoId}:`, err);
    return null;
  }
}

// ============================================================
// QUERIES (PUBLIC)
// ============================================================

export const getTopWords = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("vocabWords")
      .withIndex("by_totalCount")
      .order("desc")
      .paginate(args.paginationOpts);
  },
});

export const searchWords = query({
  args: { searchTerm: v.string() },
  handler: async (ctx, { searchTerm }) => {
    const normalizedSearchTerm = searchTerm.trim().toLowerCase();
    if (normalizedSearchTerm.length < 2) return [];

    const matches = await ctx.db
      .query("vocabWords")
      .withSearchIndex("search_word", (q) =>
        q.search("word", normalizedSearchTerm),
      )
      .take(SEARCH_CANDIDATE_LIMIT);

    return matches
      .map((word) => ({
        ...word,
        rank: word.rank ?? null,
      }))
      .sort((a, b) => {
        if (a.rank !== null && b.rank !== null && a.rank !== b.rank) {
          return a.rank - b.rank;
        }
        if (a.rank !== null) return -1;
        if (b.rank !== null) return 1;
        return b.totalCount - a.totalCount;
      })
      .slice(0, SEARCH_RESULT_LIMIT);
  },
});

export const getVocabStats = query({
  handler: async (ctx) => {
    return await ctx.db.query("vocabMeta").first();
  },
});

export const getTopWordsSimple = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    return await ctx.db
      .query("vocabWords")
      .withIndex("by_totalCount")
      .order("desc")
      .take(limit ?? 200);
  },
});

// ============================================================
// PUBLIC MUTATIONS (for external scripts / CI)
// ============================================================

export const listUnprocessedVideos = query({
  args: {
    limit: v.optional(v.number()),
    // YouTube blocks datacenter IPs, so videos the cloud pipeline gave up on
    // are usually fetchable from a residential connection. This lets the local
    // scraper pick those back up.
    includeFailed: v.optional(v.boolean()),
  },
  handler: async (ctx, { limit, includeFailed }) => {
    const allVideos = await ctx.db.query("videos").collect();
    const max = limit ?? 50;
    const result: Array<{ videoId: string; title: string }> = [];
    const retryable: Array<{ videoId: string; title: string }> = [];

    for (const video of allVideos) {
      const transcript = await ctx.db
        .query("transcripts")
        .withIndex("by_videoId", (q) => q.eq("videoId", video.videoId))
        .first();

      if (!transcript) {
        result.push({ videoId: video.videoId, title: video.title });
        if (result.length >= max) break;
        continue;
      }

      if (transcript.status === "success") continue;
      if (transcript.status === "pending" || includeFailed) {
        retryable.push({ videoId: video.videoId, title: video.title });
      }
    }

    return [...result, ...retryable].slice(0, max);
  },
});

export const ingestTranscript = mutation({
  args: {
    videoId: v.string(),
    text: v.optional(v.string()),
    status: v.string(),
    wordCounts: v.optional(
      v.array(v.object({ word: v.string(), count: v.number() })),
    ),
  },
  handler: async (ctx, args) => {
    // Save transcript (idempotent, but allows upgrading no_captions → success)
    const existing = await ctx.db
      .query("transcripts")
      .withIndex("by_videoId", (q) => q.eq("videoId", args.videoId))
      .first();
    if (existing) {
      if (existing.status === "success" || args.status !== "success") {
        // Still record the attempt so the backoff advances.
        if (existing.status !== "success" && args.status !== "success") {
          await ctx.db.patch(existing._id, {
            attempts: (existing.attempts ?? 0) + 1,
            processedAt: Date.now(),
          });
        }
        return { skipped: true };
      }
      // Overwrite a failed/no_captions record with a successful one
      await ctx.db.delete(existing._id);
    }

    await ctx.db.insert("transcripts", {
      videoId: args.videoId,
      status: args.status,
      processedAt: Date.now(),
    });

    // Update vocab words if provided
    let newWords = 0;
    let totalOccurrences = 0;
    if (args.wordCounts) {
      for (const { word, count } of args.wordCounts) {
        totalOccurrences += count;
        const existingWord = await ctx.db
          .query("vocabWords")
          .withIndex("by_word", (q) => q.eq("word", word))
          .first();
        if (existingWord) {
          await ctx.db.patch(existingWord._id, {
            totalCount: existingWord.totalCount + count,
            videoCount: existingWord.videoCount + 1,
          });
        } else {
          newWords++;
          await ctx.db.insert("vocabWords", {
            word,
            totalCount: count,
            videoCount: 1,
          });
        }
      }
    }

    // Incremental meta update. `existing` was a non-success record we just
    // replaced, so it was already counted as processed — don't count it twice.
    const meta = await ctx.db.query("vocabMeta").first();
    if (meta) {
      await ctx.db.patch(meta._id, {
        totalUniqueWords: meta.totalUniqueWords + newWords,
        totalWordOccurrences: meta.totalWordOccurrences + totalOccurrences,
        totalVideosProcessed: meta.totalVideosProcessed + (existing ? 0 : 1),
        totalVideosWithTranscripts:
          meta.totalVideosWithTranscripts +
          (args.status === "success" ? 1 : 0),
        lastUpdatedAt: Date.now(),
      });
    }

    if (args.wordCounts?.length) {
      await scheduleRankRefreshIfNeeded(ctx);
    }

    return { ingested: true };
  },
});

// ============================================================
// QUERIES (INTERNAL)
// ============================================================

export const getUnprocessedVideos = internalQuery({
  args: { limit: v.number() },
  handler: async (ctx, { limit }) => {
    const allVideos = await ctx.db.query("videos").collect();
    const now = Date.now();

    // Videos we've never looked at go first. Retries are only picked up once
    // their backoff has elapsed — otherwise a handful of caption-less videos
    // sit at the head of the queue forever and nothing behind them ever runs.
    const fresh = [];
    const retries = [];

    for (const video of allVideos) {
      const transcript = await ctx.db
        .query("transcripts")
        .withIndex("by_videoId", (q) => q.eq("videoId", video.videoId))
        .first();

      if (!transcript) {
        fresh.push(video);
        if (fresh.length >= limit) break;
        continue;
      }

      if (
        transcript.status === "pending" &&
        (transcript.nextAttemptAt ?? 0) <= now
      ) {
        retries.push(video);
      }
    }

    return [...fresh, ...retries].slice(0, limit);
  },
});

// ============================================================
// MUTATIONS (INTERNAL)
// ============================================================

export const saveTranscript = internalMutation({
  args: {
    videoId: v.string(),
    text: v.optional(v.string()),
    status: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("transcripts")
      .withIndex("by_videoId", (q) => q.eq("videoId", args.videoId))
      .first();

    // A success supersedes an earlier pending/no_captions record.
    if (existing) {
      if (existing.status === "success" || args.status !== "success") return;
      await ctx.db.delete(existing._id);
    }

    await ctx.db.insert("transcripts", {
      videoId: args.videoId,
      status: args.status,
      processedAt: Date.now(),
    });
  },
});

/**
 * Record a failed transcript fetch with exponential backoff. Captions usually
 * appear a few minutes after upload, but some videos never get them — so we
 * retry on a widening schedule and eventually stop instead of re-fetching the
 * same dead videos on every cron run.
 */
export const recordTranscriptAttempt = internalMutation({
  args: { videoId: v.string() },
  handler: async (ctx, { videoId }) => {
    const existing = await ctx.db
      .query("transcripts")
      .withIndex("by_videoId", (q) => q.eq("videoId", videoId))
      .first();

    if (existing?.status === "success") return;

    const attempts = (existing?.attempts ?? 0) + 1;
    const exhausted = attempts >= TRANSCRIPT_BACKOFF_MS.length;
    const fields = {
      videoId,
      status: exhausted ? "no_captions" : "pending",
      processedAt: Date.now(),
      attempts,
      nextAttemptAt: exhausted
        ? undefined
        : Date.now() + TRANSCRIPT_BACKOFF_MS[attempts - 1],
    };

    if (existing) {
      await ctx.db.patch(existing._id, fields);
    } else {
      await ctx.db.insert("transcripts", fields);
    }
  },
});

export const updateVocabFromTranscript = internalMutation({
  args: {
    wordCounts: v.array(
      v.object({
        word: v.string(),
        count: v.number(),
      }),
    ),
  },
  handler: async (ctx, { wordCounts }) => {
    for (const { word, count } of wordCounts) {
      const existing = await ctx.db
        .query("vocabWords")
        .withIndex("by_word", (q) => q.eq("word", word))
        .first();

      if (existing) {
        await ctx.db.patch(existing._id, {
          totalCount: existing.totalCount + count,
          videoCount: existing.videoCount + 1,
        });
      } else {
        await ctx.db.insert("vocabWords", {
          word,
          totalCount: count,
          videoCount: 1,
        });
      }
    }
  },
});

export const refreshVocabMeta = internalMutation({
  args: {
    incrementWords: v.optional(v.number()),
    incrementOccurrences: v.optional(v.number()),
    incrementProcessed: v.optional(v.number()),
    incrementWithTranscripts: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("vocabMeta").first();

    // Video/transcript counts are always recomputed — both tables are small
    // and bounded. Word totals are only ever adjusted by increment, because
    // vocabWords is far larger than a single transaction may read.
    const [videos, transcripts] = await Promise.all([
      ctx.db.query("videos").collect(),
      ctx.db.query("transcripts").collect(),
    ]);

    const uniqueVideoIds = new Set(videos.map((video) => video.videoId));
    const processedVideoIds = new Set<string>();
    const transcriptVideoIds = new Set<string>();

    for (const transcript of transcripts) {
      if (!uniqueVideoIds.has(transcript.videoId)) continue;
      // "pending" means we're still retrying, so it isn't processed yet.
      if (transcript.status === "pending") continue;

      processedVideoIds.add(transcript.videoId);
      if (transcript.status === "success") {
        transcriptVideoIds.add(transcript.videoId);
      }
    }

    const counts = {
      totalChannelVideos: uniqueVideoIds.size,
      totalVideosProcessed: processedVideoIds.size,
      totalVideosWithTranscripts: transcriptVideoIds.size,
      lastUpdatedAt: Date.now(),
    };

    if (!existing) {
      await ctx.db.insert("vocabMeta", {
        ...counts,
        totalUniqueWords: args.incrementWords ?? 0,
        totalWordOccurrences: args.incrementOccurrences ?? 0,
      });
      return;
    }

    await ctx.db.patch(existing._id, {
      ...counts,
      totalUniqueWords: existing.totalUniqueWords + (args.incrementWords ?? 0),
      totalWordOccurrences:
        existing.totalWordOccurrences + (args.incrementOccurrences ?? 0),
    });
  },
});

export const enqueueRankRefresh = internalMutation({
  args: {},
  handler: async (ctx) => {
    await scheduleRankRefreshIfNeeded(ctx);
  },
});

export const refreshVocabRanksBatch = internalMutation({
  args: {
    cursor: v.union(v.null(), v.string()),
    offset: v.number(),
  },
  handler: async (ctx, { cursor, offset }) => {
    const page = await ctx.db
      .query("vocabWords")
      .withIndex("by_totalCount")
      .order("desc")
      .paginate({ numItems: RANK_BATCH_SIZE, cursor });

    for (const [index, word] of page.page.entries()) {
      const nextRank = offset + index + 1;
      if (word.rank === nextRank) continue;
      await ctx.db.patch(word._id, { rank: nextRank });
    }

    return {
      continueCursor: page.continueCursor,
      isDone: page.isDone,
      nextOffset: offset + page.page.length,
    };
  },
});

export const markRankRefreshComplete = internalMutation({
  args: {},
  handler: async (ctx) => {
    const meta = await ctx.db.query("vocabMeta").first();
    if (!meta) return;

    await ctx.db.patch(meta._id, {
      lastRankedAt: Date.now(),
      rankRefreshQueuedAt: undefined,
    });
  },
});

// ============================================================
// ACTIONS (INTERNAL)
// ============================================================

export const processUnprocessedVideos = internalAction({
  handler: async (ctx) => {
    const unprocessed = await ctx.runQuery(
      internal.vocab.getUnprocessedVideos,
      { limit: BATCH_SIZE },
    );

    if (unprocessed.length === 0) {
      return;
    }

    console.info(`Processing ${unprocessed.length} video transcripts`);

    for (const video of unprocessed) {
      try {
        const text = await fetchTranscriptText(video.videoId);

        if (text) {
          await ctx.runMutation(internal.vocab.saveTranscript, {
            videoId: video.videoId,
            text,
            status: "success",
          });

          const wordCounts = processWords(text);
          const wordArray = Array.from(wordCounts.entries()).map(
            ([word, count]) => ({ word, count }),
          );

          for (let i = 0; i < wordArray.length; i += WORD_BATCH_SIZE) {
            await ctx.runMutation(internal.vocab.updateVocabFromTranscript, {
              wordCounts: wordArray.slice(i, i + WORD_BATCH_SIZE),
            });
          }

          console.info(
            `✓ "${video.title}" — ${wordCounts.size} unique words`,
          );
        } else {
          // Captions may simply not be generated yet, so schedule a retry
          // rather than writing this video off.
          await ctx.runMutation(internal.vocab.recordTranscriptAttempt, {
            videoId: video.videoId,
          });
          console.info(`✗ No captions yet for "${video.title}" — will retry`);
        }

        await new Promise((resolve) => setTimeout(resolve, 1500));
      } catch (err) {
        await ctx.runMutation(internal.vocab.recordTranscriptAttempt, {
          videoId: video.videoId,
        });
        console.error(`Error processing ${video.videoId} — will retry:`, err);
      }
    }

    await ctx.runMutation(internal.vocab.refreshVocabMeta, {});
    await ctx.runMutation(internal.vocab.enqueueRankRefresh, {});
  },
});

export const refreshVocabRanks = internalAction({
  args: {},
  handler: async (ctx) => {
    let cursor: string | null = null;
    let offset = 0;

    while (true) {
      const result: RankRefreshBatchResult = await ctx.runMutation(
        internal.vocab.refreshVocabRanksBatch,
        { cursor, offset },
      );

      cursor = result.continueCursor;
      offset = result.nextOffset;

      if (result.isDone) break;
    }

    await ctx.runMutation(internal.vocab.markRankRefreshComplete, {});
  },
});
