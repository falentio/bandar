import * as v from "valibot";
import { InputModalitySchema, type InputModality } from "../../../shared/providers";
import {
  entryOf,
  fromPerToken,
  optionalPrices,
  readPublicModelIds,
  type ModelPrices,
} from "../catalog";
import { UpstreamError } from "../types";
import type { CatalogRequest, ModelCatalogEntry } from "../types";

/** The priced feed sits at the origin root: not under /v1, and not the baseUrl + "/models" list. */
const LOGITS_PRICING_URL = "https://api.logits.com/models";

const AmountSchema = v.union([v.string(), v.number()]);

const PricingSchema = v.object({
  type: v.string(),
  cost_usd: AmountSchema,
});

const LengthSchema = v.object({ value: v.number(), unit: v.string() });

/** The vendor's modality block; the shared InputModalitySchema picks which of its types bandar reads. */
const FeedModalitySchema = v.object({
  type: v.string(),
  supported_inputs: v.optional(
    v.nullable(v.object({ max_context_length: v.optional(v.nullable(LengthSchema)) })),
  ),
  max_length: v.optional(v.nullable(LengthSchema)),
  pricing: v.optional(v.nullable(v.array(PricingSchema))),
});

const ModelSchema = v.object({
  id: v.string(),
  input_modalities: v.optional(v.nullable(v.array(FeedModalitySchema))),
  output_modalities: v.optional(v.nullable(v.array(FeedModalitySchema))),
});

/** The feed bumps schema_version without notice, so it is declared and never pinned. */
const FeedSchema = v.object({
  schema_version: v.optional(v.string()),
  data: v.array(ModelSchema),
});

type Model = v.InferOutput<typeof ModelSchema>;

type Pricing = v.InferOutput<typeof PricingSchema>;

type Length = v.InferOutput<typeof LengthSchema>;

export async function fetchLogitsCatalog(
  request: CatalogRequest,
): Promise<readonly ModelCatalogEntry[]> {
  const priced = await optionalPrices(readPricing(request), request.signal);

  // The priced feed is the model list; the keyless /v1/models ids are the fallback, unpriced.
  if (priced !== null) return priced;

  return (await readPublicModelIds(request)).map((id) => entryOf(id));
}

async function readPricing(request: CatalogRequest): Promise<readonly ModelCatalogEntry[]> {
  const url = request.catalogUrl ?? LOGITS_PRICING_URL;

  const response = await fetch(url, { signal: request.signal }).catch((error: Error) => {
    throw new UpstreamError(`could not read the logits pricing: ${error.message}`, "network");
  });

  if (!response.ok) {
    throw new UpstreamError(
      `could not read the logits pricing (${response.status})`,
      "unavailable",
      response.status,
    );
  }

  const parsed = v.safeParse(FeedSchema, await response.json().catch(() => null));

  if (!parsed.success) throw new UpstreamError("the logits pricing is not readable", "protocol");

  const seen = new Set<string>();

  return parsed.output.data.flatMap((model) => {
    if (seen.has(model.id)) return [];

    seen.add(model.id);

    return [
      entryOf(model.id, pricesOf(model), {
        contextWindow: contextOf(model),
        maxOutput: maxOutputOf(model),
        inputModalities: modalitiesOf(model),
      }),
    ];
  });
}

/** Prices are USD per token on this feed, so fromPerToken is the join and fromPerMtok is not. */
function pricesOf(model: Model): ModelPrices {
  const inputs = (model.input_modalities ?? []).flatMap((one) => one.pricing ?? []);
  const outputs = (model.output_modalities ?? []).flatMap((one) => one.pricing ?? []);

  return {
    inputPricePerMtok: costOf(inputs, "prompt"),
    cacheInputPricePerMtok: costOf(inputs, "cached_prompt"),
    outputPricePerMtok: costOf(outputs, "completion"),
  };
}

function costOf(pricing: readonly Pricing[], type: string): number | null {
  return fromPerToken(pricing.find((row) => row.type === type)?.cost_usd);
}

const TOKEN_UNITS = new Set(["token", "tokens"]);

/** A length the feed quotes in a unit bandar cannot scale is unknown, not zero. */
function tokensOf(lengths: readonly Length[]): number | null {
  const tokens = lengths.find(
    (length) => TOKEN_UNITS.has(length.unit.toLowerCase()) && length.value > 0,
  );

  return tokens === undefined ? null : tokens.value;
}

function contextOf(model: Model): number | null {
  return tokensOf(
    (model.input_modalities ?? []).flatMap((one) => {
      const length = one.supported_inputs?.max_context_length;

      return length === undefined || length === null ? [] : [length];
    }),
  );
}

function maxOutputOf(model: Model): number | null {
  return tokensOf(
    (model.output_modalities ?? []).flatMap((one) => {
      const length = one.max_length;

      return length === undefined || length === null ? [] : [length];
    }),
  );
}

/** Null when the feed names no modality bandar models: an empty list would read as "text only". */
function modalitiesOf(model: Model): readonly InputModality[] | null {
  const parsed = (model.input_modalities ?? []).flatMap((one) => {
    const modality = v.safeParse(InputModalitySchema, one.type);

    return modality.success ? [modality.output] : [];
  });

  const unique = [...new Set(parsed)];

  return unique.length === 0 ? null : unique;
}
