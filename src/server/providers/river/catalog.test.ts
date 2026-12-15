import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { JsonValue } from "../../../shared/json";
import { fetchRiverCatalog } from "./catalog";

const FLOW = {
  model: "deepseek-ai/DeepSeek-V4.1-Flash",
  input: 0.12,
  cached_input: 0.0024,
  output: 0.48,
};

const NO_CACHE_TIER = { model: "deepseek-ai/DeepSeek-V4.1-Flash-1017", input: 0.12, output: 0.48 };

function respond(body: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type FeedFetch = (url: string, init: RequestInit) => Promise<Response>;

const catalogOf = (fetch: FeedFetch, catalogUrl: string | null = null) => {
  vi.stubGlobal("fetch", fetch);

  return fetchRiverCatalog({
    baseUrl: "https://console.river.ai/api/v1",
    catalogUrl,
    credential: () => Promise.resolve({ authMode: "api-key", apiKey: "test" }),
    signal: new AbortController().signal,
  });
};

const entriesOf = (inference: readonly JsonValue[]) =>
  catalogOf(() => Promise.resolve(respond({ inference })));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("river catalog", () => {
  test("a per-million price lands as listed, cache tier and all", async () => {
    expect(await entriesOf([FLOW])).toEqual([
      {
        upstreamModel: "deepseek-ai/DeepSeek-V4.1-Flash",
        label: "deepseek-ai/DeepSeek-V4.1-Flash",
        inputPricePerMtok: 0.12,
        cacheInputPricePerMtok: 0.0024,
        outputPricePerMtok: 0.48,
        contextWindow: null,
        maxOutput: null,
        inputModalities: null,
      },
    ]);
  });

  test("a row with no cached_input leaves the cache tier unknown, not zero", async () => {
    const [entry] = await entriesOf([NO_CACHE_TIER]);

    expect(entry?.inputPricePerMtok).toBe(0.12);
    expect(entry?.cacheInputPricePerMtok).toBeNull();
    expect(entry?.outputPricePerMtok).toBe(0.48);
  });

  test("a repeated model imports once, under the row the feed lists first", async () => {
    const entries = await entriesOf([
      FLOW,
      { model: "deepseek-ai/DeepSeek-V4.1-Flash", input: 9, output: 9 },
    ]);

    expect(entries.map((entry) => entry.upstreamModel)).toEqual([
      "deepseek-ai/DeepSeek-V4.1-Flash",
    ]);
    expect(entries[0]?.inputPricePerMtok).toBe(0.12);
  });

  test("an unreadable pricing feed falls back to the keyed list, unpriced", async () => {
    const urls: string[] = [];

    vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
      urls.push(input);

      if (!input.endsWith("/v1/models")) return Promise.resolve(respond({ error: "gone" }, 503));

      expect(new Headers(init.headers).get("authorization")).toBe("Bearer test");

      return Promise.resolve(
        respond({
          object: "list",
          data: [{ id: "deepseek-ai/DeepSeek-V4.1-Flash", object: "model" }],
        }),
      );
    });

    const entries = await fetchRiverCatalog({
      baseUrl: "https://console.river.ai/api/v1",
      catalogUrl: null,
      credential: () => Promise.resolve({ authMode: "api-key", apiKey: "test" }),
      signal: new AbortController().signal,
    });

    expect(urls).toEqual([
      "https://console.river.ai/api/public/pricing",
      "https://console.river.ai/api/v1/models",
    ]);
    expect(entries).toEqual([
      {
        upstreamModel: "deepseek-ai/DeepSeek-V4.1-Flash",
        label: "deepseek-ai/DeepSeek-V4.1-Flash",
        inputPricePerMtok: null,
        cacheInputPricePerMtok: null,
        outputPricePerMtok: null,
        contextWindow: null,
        maxOutput: null,
        inputModalities: null,
      },
    ]);
  });

  test("the feed is read at the public pricing URL by default and at the configured URL when set", async () => {
    const urls: string[] = [];

    const read = (url: string | null) =>
      catalogOf((input) => {
        urls.push(input);

        return Promise.resolve(respond({ inference: [FLOW] }));
      }, url);

    await read(null);
    await read("http://127.0.0.1:9/river/pricing");

    expect(urls).toEqual([
      "https://console.river.ai/api/public/pricing",
      "http://127.0.0.1:9/river/pricing",
    ]);
  });
});
