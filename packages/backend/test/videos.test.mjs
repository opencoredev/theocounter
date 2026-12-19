import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api.js";
import schema from "../convex/schema.ts";

test("a late upload splits the spanning drought exactly once and Shorts leave it alone", async () => {
  const t = convexTest(schema, {
    "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
    "../convex/videos.ts": () => import("../convex/videos.ts"),
  });
  const insert = (videoId, publishedAt, kind = "long") =>
    t.mutation(internal.videos.insertVideo, {
      videoId,
      title: videoId,
      thumbnailUrl: "",
      publishedAt,
      kind,
    });
  const intervals = async () =>
    (await t.query(api.videos.getDroughts, {}))
      .sort((a, b) => a.startTime - b.startTime)
      .map((row) => [row.startVideoId, row.endVideoId, row.startTime, row.endTime, row.durationMs]);

  await insert("A", 10);
  await insert("C", 50);
  expect(await intervals()).toEqual([["A", "C", 10, 50, 40]]);

  await insert("B", 20);
  const split = [
    ["A", "B", 10, 20, 10],
    ["B", "C", 20, 50, 30],
  ];
  expect(await intervals()).toEqual(split);
  await insert("B", 20);
  expect(await intervals()).toEqual(split);
  expect(await t.query(api.videos.getLatestVideo, {})).toMatchObject({ videoId: "C" });
  expect(await t.run((ctx) => ctx.db.query("videos").collect())).toHaveLength(3);

  await insert("S", 30, "short");
  expect(await intervals()).toEqual(split);
  expect(await t.query(api.videos.getLatestShorts, {})).toMatchObject([{ videoId: "S" }]);
});
