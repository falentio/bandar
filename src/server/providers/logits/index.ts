import { BUILT_IN_PROVIDERS } from "../../../shared/providers";
import { anthropicAdapter } from "../anthropic/adapter";
import { bearerHeaders } from "../http";
import { bearerAdapter } from "../openai/compatible";
import { responsesAdapter } from "../openai/responses";
import { always, type BuiltInProviderDefinition } from "../types";
import { fetchLogitsCatalog } from "./catalog";

const settings = BUILT_IN_PROVIDERS.logits;

export const logits: BuiltInProviderDefinition<"logits"> = {
  kind: "logits",
  authModes: ["api-key"],
  builtIn: {
    name: settings.name,
    slug: settings.slug,
  },
  routes: {
    chat: { adapter: bearerAdapter("logits", "logits") },
    responses: {
      adapter: responsesAdapter({
        kind: "logits",
        label: "logits (responses)",
        headers: bearerHeaders,
      }),
    },
    messages: {
      adapter: anthropicAdapter({
        kind: "logits",
        label: "logits (messages)",
        headers: bearerHeaders,
      }),
    },
  },
  defaultCompat: always("chat"),
  catalog: fetchLogitsCatalog,
};
