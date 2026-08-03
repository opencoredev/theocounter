/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as crons from "../crons.js";
import type * as emails from "../emails.js";
import type * as healthCheck from "../healthCheck.js";
import type * as presence from "../presence.js";
import type * as seed from "../seed.js";
import type * as subscribers from "../subscribers.js";
import type * as testing from "../testing.js";
import type * as videos from "../videos.js";
import type * as vocab from "../vocab.js";
import type * as youtube from "../youtube.js";
import type * as youtubeApi from "../youtubeApi.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  crons: typeof crons;
  emails: typeof emails;
  healthCheck: typeof healthCheck;
  presence: typeof presence;
  seed: typeof seed;
  subscribers: typeof subscribers;
  testing: typeof testing;
  videos: typeof videos;
  vocab: typeof vocab;
  youtube: typeof youtube;
  youtubeApi: typeof youtubeApi;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
