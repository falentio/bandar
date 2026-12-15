import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { JsonValue } from "../../../shared/json";
import { fetchLogitsCatalog } from "./catalog";

const FLASH: JsonValue = {
  id: "deepseek/deepseek-v4.1-flash",
  name: "DeepSeek V4.1 Flash",
  input_modalities: [
    {
      type: "text",
      supported_inputs: { max_context_length: { value: 131072, unit: "tokens" } },
      pricing: [
        { type: "prompt", unit: "token", cost_usd: "0.00000015" },
        { type: "cached_prompt", unit: "token", cost_usd: "0.000000003" },
      ],
    },
    { type: "image" },
  ],
  output_modalities: [
    {
      type: "text",
      max_length: { value: 65536, unit: "tokens" },
      pricing: [{ type: "completion", unit: "token", cost_usd: "0.0000006" }],
    },
  ],
};

const FLASH_1214: JsonValue = {
  id: "deepseek/deepseek-v4.1-flash-1214",
  name: "DeepSeek V4.1 Flash 1214",
  input_modalities: [
    {
      type: "text",
      supported_inputs: { max_context_length: { value: 1048576, unit: "token" } },
      pricing: [
        { type: "prompt", unit: "token", cost_usd: "0.00000015" },
        { type: "cached_prompt", unit: "token", cost_usd: "0.000000003" },
      ],
    },
    { type: "image" },
  ],
  output_modalities: [
    {
      type: "text",
      max_length: { value: 393216, unit: "token" },
      pricing: [{ type: "completion", unit: "token", cost_usd: "0.0000006" }],
    },
  ],
};

const KIMI = { id: "moonshotai/kimi-k3.1-pro" };

const UNMODELLED = { id: "logits/odd-inputs", input_modalities: [{ type: "document" }] };

function respond(body: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type FeedFetch = (url: string, init: RequestInit) => Promise<Response>;

const catalogOf = (fetch: FeedFetch, catalogUrl: string | null = null) => {
  vi.stubGlobal("fetch", fetch);

  return fetchLogitsCatalog({
    baseUrl: "https://api.logits.com/v1",
    catalogUrl,
    credential: () => Promise.resolve({ authMode: "api-key", apiKey: "test" }),
    signal: new AbortController().signal,
  });
};

const entriesOf = (data: readonly JsonValue[]) =>
  catalogOf(() => Promise.resolve(respond({ data })));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("logits catalog", () => {
  test("a per-token price lands per million, and the limits ride along", async () => {
    expect(await entriesOf([FLASH])).toEqual([
      {
        upstreamModel: "deepseek/deepseek-v4.1-flash",
        label: "deepseek/deepseek-v4.1-flash",
        inputPricePerMtok: 0.15,
        cacheInputPricePerMtok: 0.003,
        outputPricePerMtok: 0.6,
        contextWindow: 131072,
        maxOutput: 65536,
        inputModalities: ["text", "image"],
      },
    ]);
  });

  test("a price filed under a second modality still prices the model's input", async () => {
    const [entry] = await entriesOf([
      {
        id: "logits/image-only-pricing",
        input_modalities: [
          { type: "text" },
          { type: "image", pricing: [{ type: "prompt", cost_usd: "0.00000025" }] },
        ],
      },
    ]);

    expect(entry?.inputPricePerMtok).toBe(0.25);
  });

  test("an input type bandar does not model reads unknown, never text alone", async () => {
    const [entry] = await entriesOf([UNMODELLED]);

    expect(entry?.inputModalities).toBeNull();
  });

  test("a limit in a unit bandar cannot scale is unknown, not zero", async () => {
    const [entry] = await entriesOf([
      {
        id: "logits/megabyte-window",
        input_modalities: [
          { type: "text", supported_inputs: { max_context_length: { value: 2, unit: "MB" } } },
        ],
      },
    ]);

    expect(entry?.contextWindow).toBeNull();
  });

  test("a repeated id imports once, under the row the feed lists first", async () => {
    const entries = await entriesOf([FLASH, { id: "deepseek/deepseek-v4.1-flash" }]);

    expect(entries.map((entry) => entry.upstreamModel)).toEqual(["deepseek/deepseek-v4.1-flash"]);
    expect(entries[0]?.inputPricePerMtok).toBe(0.15);
  });

  test("a dated snapshot imports beside the undated id it snapshots", async () => {
    const entries = await entriesOf([FLASH, FLASH_1214]);

    expect(entries.map((entry) => entry.upstreamModel)).toEqual([
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash-1214",
    ]);
    expect(entries.map((entry) => entry.label)).toEqual([
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash-1214",
    ]);
    expect(entries[1]?.inputPricePerMtok).toBe(0.15);
    expect(entries[1]?.cacheInputPricePerMtok).toBe(0.003);
    expect(entries[1]?.outputPricePerMtok).toBe(0.6);
    expect(entries[1]?.contextWindow).toBe(1048576);
    expect(entries[1]?.maxOutput).toBe(393216);
    expect(entries[1]?.inputModalities).toEqual(["text", "image"]);
  });

  test("a feed with no pricing block imports unpriced instead of throwing", async () => {
    expect(await entriesOf([KIMI])).toEqual([
      {
        upstreamModel: "moonshotai/kimi-k3.1-pro",
        label: "moonshotai/kimi-k3.1-pro",
        inputPricePerMtok: null,
        cacheInputPricePerMtok: null,
        outputPricePerMtok: null,
        contextWindow: null,
        maxOutput: null,
        inputModalities: null,
      },
    ]);
  });

  test("the feed is read at the origin root by default and at the configured URL when set", async () => {
    const urls: string[] = [];

    const read = (url: string | null) =>
      catalogOf((input) => {
        urls.push(input);

        return Promise.resolve(respond({ data: [KIMI] }));
      }, url);

    await read(null);
    await read("http://127.0.0.1:9/logits/pricing");

    expect(urls).toEqual(["https://api.logits.com/models", "http://127.0.0.1:9/logits/pricing"]);
  });

  test("an unreadable feed falls back to the keyless list, unpriced", async () => {
    const urls: string[] = [];

    vi.stubGlobal("fetch", (input: string) => {
      urls.push(input);

      return Promise.resolve(
        input.endsWith("/v1/models")
          ? respond({ object: "list", data: [{ id: "moonshotai/kimi-k3.1-pro" }] })
          : respond({ error: { message: "gone" } }, 503),
      );
    });

    const entries = await fetchLogitsCatalog({
      baseUrl: "https://api.logits.com/v1",
      catalogUrl: null,
      credential: () => Promise.resolve(null),
      signal: new AbortController().signal,
    });

    expect(urls).toEqual(["https://api.logits.com/models", "https://api.logits.com/v1/models"]);
    expect(entries).toEqual([
      {
        upstreamModel: "moonshotai/kimi-k3.1-pro",
        label: "moonshotai/kimi-k3.1-pro",
        inputPricePerMtok: null,
        cacheInputPricePerMtok: null,
        outputPricePerMtok: null,
        contextWindow: null,
        maxOutput: null,
        inputModalities: null,
      },
    ]);
  });
});
