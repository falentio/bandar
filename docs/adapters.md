# Provider adapters

The gateway speaks one canonical chat shape, built from text parts and tool
parts. An adapter owns everything between that shape and one upstream wire:
URLs, headers, request translation, response parsing, SSE event parsing, usage
extraction, and finish reason normalization.

Every adapter is synchronous to the registry but asynchronous to the network:

```ts
export interface ProviderAdapter<K extends ProviderKind = ProviderKind> {
  readonly kind: K;
  chat(input: AdapterInput): Promise<CanonicalResult>;
  stream(input: AdapterInput): AsyncGenerator<CanonicalStreamEvent, void, void>;
}

export type AdapterInput = {
  readonly target: ProviderTarget;
  readonly request: CanonicalRequest;
  readonly signal: AbortSignal;
};

export type ProviderTarget = {
  readonly providerId: string;
  readonly kind: ProviderKind;
  readonly baseUrl: string;
  readonly credential: Credential;
  readonly upstreamModel: string;
};
```

One implementation serves every OpenAI-compatible kind:
`src/server/providers/openai/compatible.ts` exposes `bearerAdapter(kind, label?)`
and `chatAdapter({ kind, label, headers })`, both returning `ProviderAdapter<K>`.
`headers` is a `HeaderFactory` from `src/server/providers/http.ts`, and
`bearerAdapter` is its plain-bearer form. Kilo Code uses `chatAdapter` for its
organization header and its own auth error; Token Harbor, Yeta, River, Nous Portal,
Hyper, and the OpenCode Go chat wire reach it through `bearerAdapter`.

`src/server/providers/openai/responses.ts` is a fourth options factory with that
shape: `responsesAdapter({ kind, label, headers })` speaks the OpenAI Responses
wire and maps it into the same canonical types. It is a separate wire rather than
a mode of `chatAdapter`, so a kind can declare both and a gateway can mount each
where it likes.

The Messages and GenAI adapters are options factories with the same shape:
`anthropicAdapter({ kind, label, headers })` and
`googleAdapter({ kind, label, headers })`. Their native instances pass
`apiKeyHeaders("x-api-key")` and `apiKeyHeaders("x-goog-api-key")`; a gateway
passes `bearerHeaders` instead. `anthropic-version` stays inside the Messages
wire, because it belongs to the protocol and not to the credential.

`credential` is the attempt's credential. The gateway opens it immediately before
the call and never passes more than one to an adapter. An OAuth credential that
is due arrives already renewed.

`Credential` is a sealed-bundle union from `src/server/credential.ts`:

```ts
| { authMode: "api-key"; apiKey: string }
| {
    authMode: "oauth";
    accessToken: string;
    organizationId: string | null;
    refreshToken: string | null;
    expiresAt: number | null;
  }
```

API-key adapters read `apiKey`. An OAuth kind reads `accessToken` and any
provider-specific account field. Kilo Code sends the token as a bearer and adds
`X-Kilocode-OrganizationID` when the account profile named an organization.
`refreshToken` and `expiresAt` are null on a Kilo Code login, which never
renews; the Nous Portal login fills both. A bundle sealed before those fields
existed parses with both null, so an old row keeps working
(`src/server/credential.test.ts`).

A message is a role and a list of parts, defined in
`src/shared/conversation.ts`: `{type: "text"}`, `{type: "tool_call"}` with the
call's id, name, and raw argument text, and `{type: "tool_result"}` with the id
it answers, its text, and whether the tool failed. Parts keep the order a turn
carried, which is the only way an Anthropic or GenAI turn that speaks, calls,
then speaks again survives the trip.

`CanonicalRequest` carries `messages` (`system | user | assistant`), `tools` (the
normalized definitions, empty when the client declared none), `toolChoice`
(`auto`, `none`, `required`, one named tool, or `null` for the wire's own
default), `temperature`, `topP`, `maxTokens`, `stop`, and `reasoning`
(absent, or a level or a token allowance; see [Thinking](#thinking)). `CanonicalResult` carries
`text`, `toolCalls` (empty for a text answer), `finishReason`, and `usage`
(`inputTokens`, `outputTokens`, each `number | null`). `CanonicalStreamEvent` is
one of:

```ts
| { type: "text"; text: string }
| { type: "tool_call_start"; call: ToolCallDraft }
| { type: "tool_call_delta"; id: string; arguments: string }
| { type: "usage"; usage: CanonicalUsage }
| { type: "finish"; reason: string | null }
```

The gateway does not read provider JSON. It sees text, a tool call, usage,
finish, or a thrown `UpstreamError`. That boundary is the extension point: a new
wire format changes one adapter file and the routes that name it.

## Ingress

Three ingress wires reach the canonical shape. `POST /v1/chat/completions`
speaks the OpenAI chat shape, `POST /v1/messages` speaks the Anthropic Messages
shape, and `POST /v1/responses` speaks the OpenAI Responses shape. All three run
`runChat`, so model references, tags with failover, credential order, cooldowns,
and analytics behave the same on any route. A wire owns its error envelope, its
completed response, and its stream frames: `src/server/router/wire.ts` holds
`openAiWire`, `src/server/router/anthropic-wire.ts` holds `anthropicWire`, and
`src/server/router/responses-wire.ts` holds `responsesWire`. Every one satisfies
`ChatWire` and a caller passes it as `ChatInput.wire`; the default is
`openAiWire`. A streamed answer opens with one `: keep-alive` comment frame
before bandar reaches the upstream, which covers the wait for the first token,
and repeats the comment every 5 seconds while the stream stays open, which
covers the silence between frames. The 5 seconds is sized for an idle window of
10 seconds or more: `idleTimeout` stays unset on bandar's own server, so
`Bun.serve` in `src/server/main.ts` runs Bun's 10 second default, and the beat
lands at half of it. A proxy that cuts after 5 seconds of silence would cut
before the beat arrives. `GATEWAY_SURFACE` in `src/shared/cli-tools.ts` records
which of the three paths this build serves, and a CLI tool whose `needs` the
build meets is reported ready.

### OpenAI chat ingress

`POST /v1/chat/completions` reads `messages` whose `role` is `system`,
`developer`, `user`, `assistant`, or `tool`, and whose `content` is a string,
an array of `{type: "text", text}` parts, or `null` on an assistant turn that
only called tools. `developer` becomes `system`, and several text parts in one
message join with a newline, so a pi transcript posts unchanged. An empty part
array is accepted as an empty turn.

A `tool` message answers an earlier call and carries that call's id as
`tool_call_id`. An `assistant` message may carry `tool_calls`, each with its id,
function name, and arguments as JSON text. `tool_call_id` on any other role, and
`tool_calls` on any other role, answer 422 naming the field.

The route reads `model`, `messages`, `stream`, `temperature`, `top_p`,
`max_tokens` or `max_completion_tokens`, `stop`, `tools`, and `tool_choice`.
A `tools` entry is `{type: "function", function: {name, description?,
parameters?}}`, and `tool_choice` is `auto`, `none`, `required`, or
`{type: "function", function: {name}}`.

A `user` message's content may also carry `{type: "image_url", image_url}`, where
`image_url` is a url string or `{url, detail?}`. The url is a `data:` base64 uri or
an http(s) address, and it becomes a pending image at its own path. An `image_url`
in a `system`, `developer`, `assistant`, or `tool` message answers 422.

Any other part type is a rejection, never a silent drop. It answers 422 with the
message and `param` naming the part's position:

```text
messages.0.content.1: image_url parts belong in a user turn
```

### Anthropic Messages ingress

`POST /v1/messages` accepts these fields:

| Field                                                  | Meaning                                                                       |
| ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `model`                                                | An address, `tags/<slug>`, or `<provider>/<model>`, resolved by `resolvePlan` |
| `messages`                                             | `user` and `assistant` turns; content is a string or an array of text blocks  |
| `system`                                               | A string or an array of text blocks; becomes the leading system message       |
| `stream`                                               | `true` answers SSE, `false` or absent answers one message                     |
| `max_tokens`, `temperature`, `top_p`, `stop_sequences` | Passed through as `maxTokens`, `temperature`, `topP`, `stop`                  |
| `tools`                                                | `{name, description?, input_schema?}`, forwarded to every upstream wire       |
| `tool_choice`                                          | `auto`, `any`, `none`, or `{type: "tool", name}`                              |
| `thinking`                                             | `{type: "enabled", budget_tokens}` becomes `{kind: "budget"}`                 |
| `output_config`                                        | `{effort}` becomes `{kind: "effort"}`                                         |

Every other field is ignored, including `metadata` and `top_k`.
Multiple text blocks in one message join with a newline, and multiple `system`
blocks join the same way.

Two block types carry tool calling and are accepted: `tool_use` in an
`assistant` turn and `tool_result` in a `user` turn. Each keeps its order among
the turn's text blocks. A `tool_use` anywhere else, or a `tool_result` in an
assistant turn, answers 422.

A `user` turn may also carry an `image` block, whose `source` is either
`{type: "base64", media_type, data}` or `{type: "url", url}`. The flat spelling
`{type: "image", media_type, data}` is read too. The block becomes a pending image
at its own path. An `image` in an `assistant` turn answers 422, and so does one in
`system`, because no egress wire accepts an image there.

Every other block type is a rejection, never a silent drop. A `document`, or any
other non-text block in `messages` or `system`, answers 422 and names the block
type and its position. A block inside a `tool_result` must also be text, named at
its own path:

```text
messages.2.content.0.content.0: image blocks are not part of this gateway
```

A client such as Claude Code connects, calls a tool, and sends the result back.

A completed answer is an Anthropic message object: `type: "message"`,
`role: "assistant"`, one text block then one `tool_use` block per call,
`stop_reason`, and
`usage: {input_tokens, output_tokens}`. `stop_reason` maps from the canonical
reason: `stop` becomes `end_turn`, `length` becomes `max_tokens`,
`tool_calls` becomes `tool_use`, and `content_filter` becomes `refusal`.

A streaming answer is SSE, and every frame has an `event:` line and a `data:`
line. The order is fixed:

```text
message_start
content_block_start   (one per text or tool_use block)
content_block_delta   (text_delta, or input_json_delta for a tool call)
content_block_stop
message_delta         (stop_reason and usage)
message_stop
```

A `tool_use` block opens as soon as the upstream names the call, so a client
shows the call before its arguments finish. A stream that produced nothing still
writes one empty text block and closes it.

The canonical stream reports usage when the upstream finishes, so
`message_start` carries `input_tokens: 0` and `message_delta` carries the
final `input_tokens` and `output_tokens`. An Anthropic client that reads usage
from `message_delta` sees the real numbers.

An upstream failure answers the Anthropic error envelope with the status bandar
uses for that kind:
`{"type":"error","error":{"type":"authentication_error","message":"..."}}`.
The status is 400 for an invalid request, 404 for a missing model or route, 429
for a rate limit, and 502 for an auth, network, protocol, or unavailable
failure. A missing or unknown gateway key is 401 with
`type: "authentication_error"`. A stream that fails after its first frame sends
one `event: error` frame with the same envelope and then closes, because the
status line is already sent.

### OpenAI Responses ingress

`POST /v1/responses` is what the Codex CLI posts when its provider block sets
`wire_api = "responses"`. It accepts these fields:

| Field                                               | Meaning                                                                                      |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `model`                                             | An address, `tags/<slug>`, or `<provider>/<model>`, resolved by `resolvePlan`                |
| `input`                                             | A string, or a list of items; see the table below                                            |
| `instructions`                                      | Read as system text; see the rewrite note                                                    |
| `stream`                                            | `true` answers SSE, `false` or absent answers one response object                            |
| `max_output_tokens`, `temperature`, `top_p`, `stop` | Passed through as `maxTokens`, `temperature`, `topP`, `stop`                                 |
| `tools`                                             | Flat `{type: "function", name, description?, parameters?}`, forwarded to every upstream wire |
| `tool_choice`                                       | `auto`, `none`, `required`, or `{type: "function", name}`                                    |
| `reasoning.effort`                                  | The seven-rung ladder, becoming `{kind: "effort"}`                                           |

`input` items become canonical turns:

| Item                                                | Turn                                                            |
| --------------------------------------------------- | --------------------------------------------------------------- |
| `"text"`                                            | one `user` turn with one text part                              |
| `{type: "message", role, content}`                  | that turn; text parts join with a newline                       |
| `{role, content}` with no `type`                    | the same message item, which is what bandar's own egress writes |
| `{type: "function_call", call_id, name, arguments}` | an `assistant` turn with one `tool_call` part                   |
| `{type: "function_call_output", call_id, output}`   | a `user` turn with one `tool_result` part                       |
| `{type: "input_image", image_url}` in user content  | a pending image at its own path                                 |

An `{type: "input_image", image_url}` content part becomes a pending image, and
`image_url` is a url string or `{url}`. Outside a `user` turn it answers 422.

A `system` or `developer` message item becomes a `system` turn. Any other item
type is a rejection, never a silent drop, and the first item that cannot be
carried is the one reported, at its own path:

```text
input.1.type: reasoning items are not part of this gateway
```

**`instructions` is a rewrite, not a passthrough.** The gateway prepends it to the
system text of the canonical request, for every egress wire including the
Responses one. A converter that reads the client's `instructions` field directly
cannot be lossless here either, so the two-request passthrough is not a free
upgrade: it would still have to fold `instructions` into the system turn.

`reasoning.summary` and `text.format` are dropped, along with any key this schema
does not name. `reasoning.effort` is checked against the canonical ladder, so an
unknown level answers 422 at `param` `reasoning.effort`. A client that sends
`stop` gets it carried to the chat and Messages wires; the Responses egress wire
has no equivalent field and drops it, exactly as it does for that ingress.

```text
response.created
response.output_item.added      the message item, or one per function call
response.content_part.added     the message's output_text part
response.output_text.delta
response.function_call_arguments.delta
response.output_text.done
response.content_part.done
response.output_item.done       one per item, the message first
response.function_call_arguments.done
response.completed
[DONE]
```

A streamed answer carries one `sequence_number` counter across every frame,
starting at 0, and an `output_index` per item in the order the items arrived, so
a call that answers before any text takes index 0. Every frame is a bare `data:`
line with no `event:` line, which is what `src/server/providers/openai/responses.ts`
reads when bandar is the client.

`response.created` is emitted on the first token, not when the request arrives.
The retry window has to survive until an upstream answers, so a rate limit on the
first credential still fails over instead of committing the client to a
`response.failed` frame. `response.failed` carries the error and `[DONE]`.

A completed answer is a Responses object: `object: "response"`, `status`
`completed` or `incomplete`, a `message` item when the answer carried text and
one `function_call` item per call, and `usage` with `input_tokens`,
`output_tokens`, `total_tokens`, and `input_tokens_details.cached_tokens`. A null
count ships as 0, and no reasoning-token count ships at all rather than a
fabricated zero. A turn with no text and no calls still carries one empty
`message`, because bandar's own client reads a 200 with an empty `output` as a
failure. `status` is `incomplete` with `incomplete_details: {reason:
"max_output_tokens"}` when the upstream stopped on length.

### Images

An image reaches the canonical shape as `{type: "image", image: ImageAsset}`, and
`ImageAsset` holds bytes only: a media type, base64 data, a byte count, and a
sha256. An ingress never produces that part directly. It produces
`{type: "image_pending", origin, at}` first, where `at` is the block's dotted
path, and the gateway resolves every pending image once per request before
`runChat` starts. The two types are separate so that an unresolved image reaching
an egress wire is a compile error and not a review comment.

The three ingress spellings:

| Wire        | Block                                                                                 | Accepted in |
| ----------- | ------------------------------------------------------------------------------------- | ----------- |
| OpenAI chat | `{type: "image_url", image_url}`, a url string or `{url, detail?}`                    | `user` only |
| Responses   | `{type: "input_image", image_url}`, a url string or `{url}`                           | `user` only |
| Messages    | `{type: "image", source: {type: "base64", media_type, data}}` or `{type: "url", url}` | `user` only |

A url is a `data:` base64 uri or an http(s) address. The four egress spellings:

| Canon                    | Wire             | Spelling                                                          |
| ------------------------ | ---------------- | ----------------------------------------------------------------- |
| `{type: "image", image}` | OpenAI chat      | `{type: "image_url", image_url: {url}}` in `messages[].content[]` |
|                          | OpenAI Responses | `{type: "input_image", image_url}` in the item's `content[]`      |
|                          | Anthropic        | `{type: "image", source: {type: "base64", media_type, data}}`     |
|                          | Google GenAI     | `{inlineData: {mimeType, data}}` in `parts[]`                     |

Neither a url nor a fetch crosses into an egress wire: every one of them receives
the bytes, already read. A turn whose parts are all text still collapses to the
plain string on the chat wire, so a client that never sends an image sees the body
it saw before. GenAI's `fileData.fileUri` is not used: it takes only a Files API
reference and cannot fetch a plain http url.

**Reading a remote image.** `fetchImage` in `src/server/media/fetch.ts` runs these
guards in order:

- http and https only.
- The host resolves through `node:dns/promises` `lookup`, and one private,
  loopback, link-local, CGNAT, or v4-mapped private answer refuses the whole name.
- The validated address is pinned through the agent's `lookup`, so a second DNS
  answer cannot move the connection. This is why the fetcher is built on
  `node:http`/`node:https` and not on `fetch`: under bun, `fetch` silently ignores
  a dispatcher.
- No redirect is followed. A 3xx is a rejection.
- The body is read with a running byte cap that cancels past 5 MiB. A
  `content-length` over the limit is refused at once, but the running cap is what
  holds when the header is absent or lies.
- The media type is the request's magic bytes, never `content-type`. A png, jpeg,
  gif, or webp prefix is required, and the sniffed type wins over whatever the
  client declared.
- A 10 second timeout, chained to the caller's own signal.

A fetch rejection answers 422 at the block's dotted path, with the reason in
plain words:

```text
messages.0.content.1: the image url resolves to 127.0.0.1, a private address this gateway will not reach
```

**The capability gate.** A request that carries an image needs `text` and
`image`, and `runChat` splits a tag's plan by what each model's catalog entry
says it reads before it attempts anything. A refused attempt never runs, so it
writes no request row and cools down nothing. When no attempt is left, the answer
is 400 `invalid_request`, naming the reference and what its models read:

```text
tags/vision cannot carry this request: it needs text and image, and vision reads text
```

An `inputModalities` of `null` means the catalog says nothing, which is unknown
and not text-only, so such a model is still tried. An image is never stripped and
never replaced with a placeholder.

**The request log.** `noteRequest` replaces every inline image with its size and
digest before the 256 KiB clip, so one large image neither fills the row nor
evicts the text beside it:

```text
data:image/png;base64,<12034 bytes, sha256 9f2c1a4e>
```

### Token count

`POST /v1/messages/count_tokens` returns `{"input_tokens": n}`. It does not call
the upstream, and it never fetches an image. `n` is the text half,
`ceil(total characters / CHARS_PER_TOKEN)` with `CHARS_PER_TOKEN = 4`, plus the
image half:
`clamp(ceil(bytes / 200), 85, 1590)` for each inline image, and the 1590 ceiling
for each remote one, whose size is not known without reading it. The text half
covers `system` and every message joined with a newline. It is an estimate for
client budgeting, not a tokenizer, and it deliberately over-reports an image:
counting too many is the safe direction.

## Registry

Each provider is a directory under `src/server/providers/<kind>/`. Its
`index.ts` exports one definition object that bundles the kind's wires with every
capability the provider has. `src/server/providers/registry.ts` holds the record:

```ts
const genericDefinitions = {
  openai,
  anthropic,
  google,
} satisfies GenericProviderDefinitions;

const builtInDefinitions = {
  kilocode,
  tokenharbor,
  yeta,
  river,
  nous,
  hyper,
  opencode,
  zro,
  codebuddy,
  logits,
} satisfies BuiltInProviderDefinitions;

const providerDefinitions: ProviderDefinitionRecord = {
  ...genericDefinitions,
  ...builtInDefinitions,
};

export function definitionFor<K extends ProviderKind>(kind: K): ProviderDefinitionRecord[K] {
  return providerDefinitions[kind];
}
```

`src/server/providers/types.ts` splits a definition in two. A generic wire has
capabilities only. A built-in also carries the settings its row is seeded with:

```ts
type DefinitionCapabilities<K extends ProviderKind> = {
  readonly routes: ProviderRoutes<K>;
  readonly defaultCompat: (upstreamModel: string) => CompatChoice;
  readonly authModes: readonly ProviderAuthMode[];
  readonly oauth?: OAuthConnector;
  readonly catalog?: ProviderCatalog;
  readonly renew?: CredentialRenewer;
};

type WireRoute<K extends ProviderKind = ProviderKind> = {
  readonly adapter: ProviderAdapter<K>;
  /** Joined onto the provider base URL for this (kind, compat) pair. */
  readonly mount?: string;
};

type ProviderRoutes<K extends ProviderKind = ProviderKind> = Readonly<
  Partial<Record<Compat, WireRoute<K>>>
>;

type CompatChoice =
  | { readonly compat: Compat }
  | { readonly compat: null; readonly reason: string };

export type GenericProviderDefinition<K extends GenericProviderKind = GenericProviderKind> =
  DefinitionCapabilities<K> & {
    readonly kind: K;
    readonly builtIn?: undefined;
  };

export type BuiltInProviderDefinition<K extends BuiltInProviderKind = BuiltInProviderKind> =
  DefinitionCapabilities<K> & {
    readonly kind: K;
    readonly builtIn: BuiltInProviderSettings;
  };
```

`Compat` is `chat | responses | messages | genai`, declared in
`src/shared/providers.ts` and orthogonal to the provider kind: `chat` is OpenAI
chat completions, `responses` is OpenAI Responses, `messages` is Anthropic
Messages, and `genai` is Google GenAI. A kind declares one route per wire it can
speak, and a route without a `mount` has its wire at the end of the base URL.
`compatsOf(kind)` answers the declared list in the shared order, and it is the
only list of a kind's compatibilities.

`defaultCompat` is the provider's own rule for one upstream model, and it is
total: a model the provider cannot route comes back as a `null` compat with the
reason, not as a missing entry. A kind whose wire never depends on the model
writes `always("chat")` and its definition stays one line longer than before.
`registry.test.ts` fails when a declared route's adapter belongs to another kind,
when a mount is not an absolute path without a trailing slash, when a default
names a route the kind does not declare, and when a `Compat` value is declared by
no kind at all.

`authModes` is the credential modes the kind can accept, and it is the only source
for them: a custom kind declares `["api-key"]`, Kilo Code declares
`["api-key", "oauth"]` because a device login and a pasted key both reach the
same bearer header, and Nous Portal declares only `["oauth"]` because the portal
issues no key. The `Provider` value on the wire carries the same list, which is
what turns into the credential dialog's tabs, and the credential routes reject an
API key for a kind that does not list `api-key` (`unsupported_mode`, HTTP 400).
`registry.test.ts` requires a kind that lists `oauth` to have a connector, so the
two cannot drift apart.

`GenericProviderDefinitions` and `BuiltInProviderDefinitions` make the compiler
fail when a kind list gains a member without a definition, when an entry carries
a `kind` that disagrees with its key, and when a built-in has no `builtIn`
settings. The key check works because each definition is annotated with its own
kind, as in `GenericProviderDefinition<"openai">` or
`BuiltInProviderDefinition<"kilocode">`. `builtInProviders` derives the seeding
list from `BUILT_IN_PROVIDER_KINDS`, so seeding order does not depend on the
record's key order.

There is no dynamic loading: the binary is compiled, so a static, exhaustive
record is the registration mechanism.

## Built-in and custom providers

`GENERIC_PROVIDER_KINDS` is the list a user sees in **Add custom provider**:
`openai`, `anthropic`, and `google`. A custom provider is a row in SQLite with
`origin = "custom"` and one of those wires. Adding one never changes code.

A built-in provider takes its name, slug, and default base URL from
`BUILT_IN_PROVIDERS` and its kind from `BUILT_IN_PROVIDER_KINDS` in
`src/shared/providers.ts`. Its behavior comes from the definition in
`src/server/providers/<kind>/`. Its row has `origin = "builtin"` and is seeded
for every account by `ensureBuiltInProviders`. There are ten: Kilo Code,
Token Harbor, Yeta, River, Nous Portal, Hyper, OpenCode Go, Zro, CodeBuddy, and Logits.
Each `index.ts` bundles its adapter with whatever else the provider has: a catalog
for all ten, an `OAuthConnector` for Kilo Code, Nous Portal, and CodeBuddy, and a
`CredentialRenewer` for Nous Portal and CodeBuddy. The endpoints are not part of the definition: seeding reads the
resolved config's `baseUrl` for the kind and updates the row in place when it
changed. The gateway reads the resolved endpoint directly, so an edit reaches it
on the next request, and the seeded row catches up on the next listing. Built-in rows
cannot be created through the provider API, edited in Settings, or removed; they
reappear on the next listing if deleted directly.

Seeding is idempotent per kind. If a custom row already owns a slug that has
since become reserved, the built-in takes the next free slug from
`availableSlug` instead of being silently suppressed, and its name falls back the
same way. That fallback is assigned once: deleting the custom row does not
restore the reserved slug. Built-ins appear in `BUILT_IN_PROVIDER_KINDS` order,
even when one is seeded later than the rest.

The distinction is about existence, not wire shape. Token Harbor, Yeta, River,
Nous Portal, Hyper, and CodeBuddy build the shared OpenAI adapter, and their
`index.ts` adds only the catalog, the login, or the renewal that is theirs. Kilo Code needs its
own adapter headers, and OpenCode Go is the one built-in that serves four wires.
Zro speaks chat on the shared OpenAI adapter and messages on the Anthropic one,
both at its one base URL and both under a bearer key, so neither route needs a
mount and `defaultCompat` sends every model to chat. Logits is the same shape with
Responses added: chat, responses, and messages all sit under its one base URL at one
bearer key, and every model defaults to chat. One quirk of that vendor's Responses
wire: `moonshotai/kimi-k3.1-pro` rejects `none` and `minimal` effort with a 400 there,
while its chat and messages wires take the whole ladder.

## Endpoints

`src/server/providers/endpoints.ts` is the one table of provider host names. Each
built-in kind declares the fields it uses, and each field carries the environment
variable that used to feed it, the built-in default, and the help text the
generated schema shows:

| kind          | field        | environment variable         | mount appended    |
| ------------- | ------------ | ---------------------------- | ----------------- |
| `kilocode`    | `baseUrl`    | `BANDAR_KILOCODE_API`        | `/api/openrouter` |
| `kilocode`    | `catalogUrl` | `BANDAR_KILOCODE_MODELS_URL` | none              |
| `tokenharbor` | `baseUrl`    | `BANDAR_TOKENHARBOR_API`     | `/v1`             |
| `yeta`        | `baseUrl`    | `BANDAR_YETA_API`            | `/v1`             |
| `river`       | `baseUrl`    | `BANDAR_RIVER_API`           | `/v1`             |
| `river`       | `catalogUrl` | `BANDAR_RIVER_PRICING_URL`   | none              |
| `nous`        | `baseUrl`    | `BANDAR_NOUS_API`            | `/v1`             |
| `nous`        | `authUrl`    | `BANDAR_NOUS_PORTAL`         | none              |
| `hyper`       | `baseUrl`    | `BANDAR_HYPER_API`           | `/v1`             |
| `opencode`    | `baseUrl`    | `BANDAR_OPENCODE_API`        | `/inference`      |
| `zro`         | `baseUrl`    | `BANDAR_ZRO_API`             | `/v1`             |
| `codebuddy`   | `baseUrl`    | `BANDAR_CODEBUDDY_API`       | `/v2`             |
| `codebuddy`   | `authUrl`    | `BANDAR_CODEBUDDY_AUTH`      | none              |
| `logits`      | `baseUrl`    | `BANDAR_LOGITS_API`          | `/v1`             |
| `logits`      | `catalogUrl` | `BANDAR_LOGITS_PRICING_URL`  | none              |

The config resolver reads `config.json` first, then the variable, then the
default. A file value is the full URL and is used as written. A variable is an
origin, so the mount completes it: `BANDAR_HYPER_API=http://127.0.0.1:9000/hyper`
resolves to `http://127.0.0.1:9000/hyper/v1`. `ProviderDeps.endpoints` carries
the result as a record of `{ baseUrl, catalogUrl, authUrl }`, with `null` for a
field the kind does not have. `endpointFor` returns the record for a built-in kind
and `null` for a generic one.

Kilocode's `authUrl` is derived from its resolved base URL, because its login and
its inference API share a host: the `/api/openrouter` suffix is stripped, and a
base URL without that suffix uses its own origin.

```ts
export type ProviderEndpoint = {
  readonly baseUrl: string;
  readonly catalogUrl: string | null;
  readonly authUrl: string | null;
};

export type ProviderEndpoints = Record<BuiltInProviderKind, ProviderEndpoint>;
```

## Catalogs

`ProviderCatalog` receives the base URL, the catalog URL, an abort signal, and the
credential the chain would try first:

```ts
export type CatalogRequest = {
  readonly baseUrl: string;
  readonly catalogUrl: string | null;
  readonly credential: () => Promise<Credential | null>;
  readonly signal: AbortSignal;
};

export type ProviderCatalog = (request: CatalogRequest) => Promise<readonly ModelCatalogEntry[]>;
```

A kind with a catalog but no separate document ignores `catalogUrl` and reads
`{baseUrl}/models`. Kilo Code and River read the document when it is set and fall
back to their built-in URL when the config leaves it out.

The refresh route passes a function that calls `readFirstCredential`, so a keyed
import uses the same key the first chat attempt would. A public catalog never
calls it, so it never decrypts a saved credential. `readModelIds` in
`src/server/providers/catalog.ts` is the common keyed catalog: `GET {base}/models`
with a bearer, and a null credential is an `invalid_request` that the API answers
as 400 ("add a key before importing the catalog"). `readPublicModelIds` is its
anonymous counterpart: one parser and one error mapping, no credential. Nous
Portal, Hyper, and OpenCode Go read their lists that way.

Prices are optional metadata. Each wire joins them its own way, and a failed join
leaves the models unpriced rather than failing the import:

| Provider     | Model list                         | Price join                                                                     |
| ------------ | ---------------------------------- | ------------------------------------------------------------------------------ |
| Token Harbor | keyed `/models`                    | none; every price is null                                                      |
| Yeta         | keyed `/models`                    | `GET {origin}/api/pricing`; input is `model_ratio * 2` USD/Mtok                |
| River        | public pricing JSON                | the list and the prices are the same document (`input`/`output`)               |
| Nous Portal  | public OpenRouter-shaped `/models` | `pricing.prompt`/`completion` per token, times 1e6                             |
| Kilo Code    | keyed gateway catalog              | `pricing.prompt`/`completion` per token, times 1e6                             |
| Hyper        | public `/models`                   | `pricing.input`/`output` already USD/Mtok, so no scaling                       |
| OpenCode Go  | public `/go/v1/models`, ids only   | the table's base-tier prices; a listed id the table cannot route never imports |
| Zro          | keyed `/v1/models`                 | the prices on its pricing page; an unknown id imports unpriced                 |
| Logits       | public origin-root `/models`       | `cost_usd` per token, times 1e6, per modality                                  |

Yeta is a New API gateway: one ratio unit is $0.002 per 1K tokens, so a ratio is
worth $2 per million and the output price is the input price times
`completion_ratio`. `quota_type = 1` means per-call pricing, so those models get
null prices. Prices are the default group's; a key in another group pays that
group's `group_ratio`, which the import does not apply. The public pricing URL defaults to
`https://console.river.ai/api/public/pricing` and is overridden with
`providers.river.catalogUrl` in `config.json`, or with `BANDAR_RIVER_PRICING_URL`
when the file leaves it out. When that document cannot be read, River falls back to
its keyed `/models` list with null prices. Nous Portal keeps only models whose
`architecture.output_modalities` includes `text`.

Hyper quotes per-million-token prices and serves one wire, so its catalog imports
every id it lists with the published price. OpenCode Go is the opposite case: the
list carries no price and no wire, so the imported set is the table's callable
rows that the list contains, in table order.

Context windows and max output take a different path. A catalog that reports
them imports the numbers; otherwise bandar asks [models.dev](https://models.dev)
for the model id and stores what it finds. models.dev lists one id under many
providers with different numbers, so a lookup prefers the entry named like the
provider and otherwise takes the smallest context window: an overstated window
makes a tool send a request the model rejects, while an understated one only
truncates. A row with neither number stays null until someone edits it in the
model dialog, and the generated CLI configs write the numbers where the tool
accepts them.

Input modalities ride along the same way: `modalities.input` at models.dev is
filtered to the five values bandar models, filled on the write path, and kept
on the row as a JSON array. A model that reports none keeps null, and a config
that gets null writes no modality keys at all.

## Errors

Adapters throw one type:

```ts
new UpstreamError(message, kind, status, resetsAt);
```

`kind` is one of `auth`, `rate_limit`, `budget_exceeded`, `invalid_request`,
`not_found`, `unavailable`, `protocol`, `network`, or `unknown`. `status` is the
upstream HTTP status when there was one. The gateway maps `rate_limit` and
`budget_exceeded` to 429, `invalid_request` to 400, `not_found` to 404, and the
rest to 502, then records the event with the error kind. `kindForStatus` answers
`unknown` for a status it does not classify, so an account-level status the
gateway has no rule for does not convict a subject. A bare 402 is read as
`budget_exceeded`, because that is the status vendors put on an exhausted
allowance.

`budget_exceeded` is the allowance being gone rather than the rate being too
high: a wait of a second will not clear it, and the vendor says when it comes
back. It is retryable like a rate limit, so the chain moves to the next
credential, and it answers 429 when no credential is left.

Each failure that points at a subject also flags it: a credential for `auth`,
`rate_limit`, and `budget_exceeded`, the provider for `unavailable` and
`network`, the model for `protocol` and `not_found`. A budget with no
credential saved is the account's own allowance, so it flags the provider
instead. `unknown` points at nobody, so the chain falls through it without
recording a flag. The gateway records the flag in SQLite and skips an attempt
whose subject is cooling down, so the next request does not repeat the same
failure until the cooldown ends.

### Reading an exhausted allowance

A kind whose wire says an allowance is gone names that itself, because a vendor's
envelope is where it puts it and no status band carries it alone:

```ts
routes: {
  chat: { adapter: bearerAdapter("zro", "zro", { budget: true }) },
  messages: {
    adapter: anthropicAdapter({ kind: "zro", label: "zro", headers: bearerHeaders, budget: true }),
  },
},
```

`budget: true` is `requireOk`'s second argument. It reads the body's `error.code`
or top-level `code`, and answers `budget_exceeded` for `budget_exceeded` and
`insufficient_quota`. The classification runs on a failure and on an OK
response both, since a wire can report the state in a 200 body, and on an OK
response only the head of the stream is read, so the caller still gets its body.

A `resetsAt` raises the cooldown to the refill, where it outlasts the ordinary
growth, and is capped at the same one day as the cooldown cap. It comes from the
vendor's own words where it names one (`"It resets in 6h 11m"` is a countdown),
and otherwise from a `Retry-After` header, which a plain status failure carries
as well.

Helpers in `src/server/providers/http.ts`:

- `joinUrl(baseUrl, "/path")` strips duplicate slashes.
- `postJson({ url, headers, body, signal })` turns a network failure into
  `UpstreamError(..., "network")` and passes an abort through.
- `postForm({ url, headers, form, signal })` sends a form-urlencoded body with
  the same network mapping.
- `requireOk(response, classify?)` reads an error envelope (`error.message`,
  `message`, or plain text) and classifies the status, after letting `classify`
  name a kind the status does not.
- `budgetOfBody(rejection)` is the classifier a `budget: true` wire passes: the
  kind's own body naming an exhausted allowance. `budgetExceeded` builds that
  error, and `codeOfBody`, `isBudgetCode`, `resetFrom`, and `retryAfterOf` are
  the pieces it reads.
- `sseData(body, signal)` yields the joined `data:` lines of each SSE event, including one
  the upstream closes on without a trailing blank line.
- `apiKeyHeaders(name)` returns a `HeaderFactory` that omits the header when the
  upstream needs no key, and `bearerHeaders` is the `Authorization: Bearer` one.

## Wire mapping

|                | OpenAI                                            | Anthropic                                                    | Google GenAI                             | Kilo Code                                         | Token Harbor, Yeta, River                         | Nous Portal                                                  |
| -------------- | ------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------- | ------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------ |
| Chat URL       | `{base}/chat/completions`                         | `{base}/messages`                                            | `{base}/models/{model}:generateContent`  | `{base}/chat/completions`                         | `{base}/chat/completions`                         | `{base}/chat/completions`                                    |
| Stream URL     | same                                              | same                                                         | `...:streamGenerateContent?alt=sse`      | same                                              | same                                              | same                                                         |
| Auth header    | `Authorization: Bearer`                           | `x-api-key` + `anthropic-version: 2023-06-01`                | `x-goog-api-key`                         | `Authorization: Bearer` + optional org header     | `Authorization: Bearer`                           | `Authorization: Bearer` with the token from the device login |
| System prompt  | a `system` message                                | top-level `system`                                           | `systemInstruction`                      | a `system` message                                | a `system` message                                | a `system` message                                           |
| Assistant role | `assistant`                                       | `assistant`                                                  | `model`                                  | `assistant`                                       | `assistant`                                       | `assistant`                                                  |
| Max tokens     | `max_tokens`                                      | required `max_tokens` (default 1024)                         | `generationConfig.maxOutputTokens`       | `max_tokens`                                      | `max_tokens`                                      | `max_tokens`                                                 |
| Stop           | `stop`                                            | `stop_sequences`                                             | `generationConfig.stopSequences`         | `stop`                                            | `stop`                                            | `stop`                                                       |
| Stream usage   | final chunk, after `stream_options.include_usage` | `message_start` + `message_delta`                            | `usageMetadata` on chunks                | final chunk, after `stream_options.include_usage` | final chunk, after `stream_options.include_usage` | final chunk, after `stream_options.include_usage`            |
| Finish reason  | native                                            | `end_turn`/`stop_sequence` → `stop`, `max_tokens` → `length` | `STOP` → `stop`, `MAX_TOKENS` → `length` | native                                            | native                                            | native                                                       |
| Image          | `{type: "image_url", image_url}`                  | `{type: "image", source: {type: "base64"}}`                  | `{inlineData: {mimeType, data}}`         | `{type: "image_url", image_url}`                  | `{type: "image_url", image_url}`                  | `{type: "image_url", image_url}`                             |

| Thinking | `reasoning_effort` | `output_config.effort`, or `thinking` for a budget | `generationConfig.thinkingConfig.thinkingBudget` | `reasoning_effort` | `reasoning_effort` | `reasoning_effort` |

Anthropic and Google reject adjacent messages with the same role in some
configurations, so both adapters merge consecutive same-role messages. Every
other wire is the OpenAI chat shape, so it is passed through unchanged apart from
optional fields the canonical request does not carry. That is one adapter
implementation, not six: Kilo Code, Token Harbor, Yeta, River, Nous Portal, and
Hyper all differ only in their headers and their catalogs.

### Thinking

A client states one intent at a time: a level, or a token allowance. The
canonical request carries whichever it got, as `reasoning`, and each wire takes
the kind it can spell:

|           | `{kind: "effort", effort}`                           | `{kind: "budget", budgetTokens}`             |
| --------- | ---------------------------------------------------- | -------------------------------------------- |
| chat      | `reasoning_effort`                                   | dropped                                      |
| Responses | `reasoning: {effort}`                                | dropped                                      |
| messages  | `output_config: {effort}`                            | `thinking: {type: "enabled", budget_tokens}` |
| genai     | `thinkingBudget` for `none`, `minimal`; else dropped | `thinkingConfig.thinkingBudget`              |

Three mappings are lossy on purpose:

- Anthropic floors its ladder at `low`, so `none` and `minimal` both travel as
  `low`. `medium` and up pass through unchanged.
- GenAI takes an allowance and no ladder above `off`, so only `none` (0) and
  `minimal` (1024) map to a number. A mid level is left out and the model keeps
  its default, instead of a number bandar guessed. `thinkingLevel` is a
  different axis and errors on models that do not serve it, so it is never
  written.
- Anthropic rejects a budget that leaves no room to answer, so its adapter raises
  `max_tokens` to `budget_tokens + 1` when the client asked for less.

`thinking: {type: "disabled"}` maps to no control at all, not to a flag: models
whose thinking cannot be turned off reject `disabled`, where omitting the field
costs nothing. A request that carries both `thinking` and `output_config.effort`
keeps the budget and drops the effort.

This is request-side only. A model's thinking still does not reach the client:
the adapters read text and tool calls from the response and discard reasoning
blocks, in `textOf` on the Responses wire and in the `content` filter on the
messages wire.

### Tool calling

Every compatibility carries tools in both directions. The canonical request
holds the definitions, the choice, the calls already in the history, and the
results the client sent back. Each wire translates them:

|             | chat                                   | Responses                     | messages                                                 | genai                                     |
| ----------- | -------------------------------------- | ----------------------------- | -------------------------------------------------------- | ----------------------------------------- |
| Definitions | `tools[].function`                     | `tools[]`, flat               | `tools[].input_schema`                                   | `tools[0].functionDeclarations`           |
| `auto`      | `"auto"`                               | `"auto"`                      | `{type: "auto"}`                                         | `mode: "AUTO"`                            |
| `none`      | `"none"`                               | `"none"`                      | `tools` omitted, since no pinned version serves the mode | `mode: "NONE"`                            |
| `required`  | `"required"`                           | `"required"`                  | `{type: "any"}`                                          | `mode: "ANY"`                             |
| one tool    | `{type: "function", function: {name}}` | `{type: "function", name}`    | `{type: "tool", name}`                                   | `mode: "ANY"` plus `allowedFunctionNames` |
| A call      | `tool_calls` on the assistant message  | a `function_call` item        | a `tool_use` block                                       | a `functionCall` part                     |
| A result    | its own `role: "tool"` message         | a `function_call_output` item | a `tool_result` block in the user turn                   | a `functionResponse` part, by name        |

Three details are per wire rather than universal:

- Arguments travel as the upstream's raw JSON text. Anthropic's `input` and
  GenAI's `args` want an object, so those two adapters parse at their own edge.
  Arguments a client sent that do not parse answer 400; arguments a model
  emitted that do not parse answer 502.
- Only Anthropic has an error flag on a result. The other three write
  `"Error: "` in front of the result text, so a failed tool still reads as a
  failure to the model.
- GenAI carries no call id, so its adapter mints `call_0`, `call_1`, and so on.
  A result comes back addressed by the function's name. A result whose call is
  not in the history answers 400, because that wire cannot address it at all.

### Responses wire

`POST {base}/responses` with `{ model, input, stream?, max_output_tokens?,
temperature?, top_p?, tools?, tool_choice? }`. `input` is a list of items: one
per text run, `{ role, content: [{ type: "input_text", text }] }`, one
`{type: "function_call", call_id, name, arguments}` per call in the history, and
one `{type: "function_call_output", call_id, output}` per result. A system
message stays an item; the wire's `instructions` field is not used. A `tools`
entry is flat, `{type: "function", name, description?, parameters?}`, and a
named `tool_choice` is `{type: "function", name}`.

The canonical `stop` has no Responses equivalent, so the adapter drops it. A model
that only speaks this wire cannot honour a stop sequence.

A non-streamed answer is the concatenation of every `output[]` item whose `type`
is `"message"`, through the `content[]` parts whose `type` is `"output_text"`.
Usage comes from `input_tokens` and `output_tokens`.

Every `output[]` item whose type is `"function_call"` becomes a tool call, with
its arguments kept as the JSON text the model wrote.

A stream carries typed events. `response.output_text.delta` is text;
`response.output_item.added` opens a function call and
`response.function_call_arguments.delta` appends to it;
`response.output_item.done` supplies the whole call for a provider that sends no
deltas; `response.completed` and `response.incomplete` carry the response's
`usage` and `status`; `response.failed` and `error` throw a `protocolError`;
any other event type is ignored. `[DONE]` ends the stream when a proxy sends one.

The finish reason maps `completed` to `stop`, `incomplete` with
`max_output_tokens` to `length`, and passes any other incomplete reason through.

Kilo Code has two URLs: the OpenRouter-shaped gateway at
`https://api.kilo.ai/api/openrouter` for chat, and the catalog at
`https://api.kilo.ai/api/gateway/models`. Its `index.ts` builds the shared
adapter with its own header hook. `catalog.ts` in the same directory reads the
catalog for **Import catalog** and turns per-token pricing into
per-million-token prices. A `-1` price means Kilo routes the model dynamically
and is stored as `null`. River's catalog is its console's public pricing JSON,
which is why it can list models before any key is saved.

## Multi-wire gateways

OpenCode Go is one kind serving four compatibilities under one bearer. Its table
lives in `./src/server/providers/opencode/models.ts`; `compat.ts` in the same
directory holds the mounts and one `Record<Compat, WireRoute<"opencode">>`, so a
compat cannot be added without its mount and adapter:

| Compat      | Mount               | Adapter            | Auth                                          |
| ----------- | ------------------- | ------------------ | --------------------------------------------- |
| `chat`      | `/go/openai/v1`     | `chatAdapter`      | `Authorization: Bearer`                       |
| `responses` | `/go/openai/v1`     | `responsesAdapter` | `Authorization: Bearer`                       |
| `messages`  | `/go/anthropic/v1`  | `anthropicAdapter` | `Authorization: Bearer` + `anthropic-version` |
| `genai`     | `/go/google/v1beta` | `googleAdapter`    | `Authorization: Bearer`                       |

`opencodeDefaultCompat` looks the model up in the table and answers the row's
compat. An id the table does not list, or a row that is a gap, comes back as a
`null` compat with the reason, which the gateway turns into a 400 before any
request leaves the process. The catalog imports the mounts from the same module,
so the list and the chat path cannot disagree about where a wire lives.

Two rules keep a multi-wire catalog honest:

1. **The table is the authority; the live list is the gate.** Only rows that are
   both listed and callable import, in table order, so a model bandar cannot route
   never becomes a row the router will try.
2. **A gap is data, not an omission.** The eight ids the docs omit (`glm-5.1`,
   `grok-4.6`, `kimi-k2.6`, `minimax-m2.5`, `minimax-m2.7`, `omen-alpha`,
   `qwen3.6-plus`, `qwen3.7-max`) stay in the table with their reason, so a
   hand-added id fails with that reason instead of a generic error. The five ids
   the gateway serves only on the Responses wire (`grok-4.7`, `gpt-6-luna`,
   `gpt-5.6-luna`, `muse-spark-1.3-contributor`, `muse-spark-1.2-contributor`)
   route there and import unpriced, because the docs publish no price for them.

A single-wire gateway is the opposite policy: Hyper imports every id its public
list returns, because its one wire cannot list a model it cannot serve.

### Two wires at one base URL

Zro is the model-independent case. Both wires sit at its base URL — `POST
{base}/chat/completions` and `POST {base}/messages` — and every model it serves
answers on both, so `zro/index.ts` declares the two routes inline: no `mount`,
no per-model table, and no `compat.ts` record. The default is `always("chat")`,
the documented primary and the wire an OpenAI-shaped client speaks; a model moves
to Messages through the per-model override.

Both of its routes carry `budget: true`, the classification sits at the
adapter rather than the definition: which wire answers is a per-model choice, so
a model moved to Messages would otherwise lose the reading the chat route has.
Its answer is the Zro billing envelope — `code: "budget_exceeded"` with a
message naming the refill — and it flags the spent credential for that long.

A `compat.ts` record earns its place when each model needs a different wire, as
on OpenCode Go. Where one default covers every model, the routes belong in
`index.ts` and the catalog takes its prices from a table rather than gating the
import on one.

Zro's catalog also folds ids: its `/v1/models` lists one model as both
`glm-5.3-flash` and `zro/glm-5.3-flash`, and both answer the same weights, so
`fetchZroCatalog` keeps the bare id its docs name and drops the prefixed twin. An
id listed only with the prefix imports as listed, and its address carries the prefix
twice, because an address prefixes the id the vendor answers to.

## Per-model compatibility

A provider row fixes the kind; a model row may fix its wire. The override lives in
`provider_models.compat` as raw text, with no default and no backfill, and only an
override is ever stored: `NULL` means "the provider's own default" in SQL, in
`resolvePlan`, in `routeAttempt`, and on the dashboard.

`routeAttempt` resolves an attempt's wire in one order: a declared override, then
the provider's `defaultCompat` for that upstream model, then a 400. An override the
kind no longer declares is treated as absent, so a row that outlives its wire
degrades to the default instead of failing the request. `parseCompat` reads the raw
column, so a value this build does not name comes back as `null`: the row shows
"Provider default" and answers there, and the next `PUT` overwrites the stored
value with one the build knows. A value this build does name but the kind no
longer declares is a different case: it stays in the row as a wire the provider
cannot serve, so the select lists it as unavailable instead of showing the
default.

The `Provider` value carries both sides of the decision per model, so the dashboard
never recomputes it:

- `compat` is the stored override, or `null`.
- `defaultCompat` is the wire the next request uses when no override is set, or
  `null` when the provider cannot route that id at all.
- `compats` on the provider is `compatsOf(kind)`: the list the model row offers.

`PUT /api/providers/:id/models/:modelId` takes `{ compat: Compat | null }` and
returns the whole provider, like the other model routes. It answers 404 when the
provider or the model does not exist, and 422 (`validation`) for a compat the kind
does not declare. A `null` body clears the override.

On OpenCode Go, `defaultCompat` is the table, so the override is how a listed id is
put on another wire. Importing a catalog never touches an existing row: a re-import
skips an upstream model it already has, so it cannot clobber a user's override.

A model's edit dialog carries one native select labelled `Protocol`. Its first
option is `Provider default (<wire>)`, or `Provider default
(no wire)` for a model the provider cannot route, then one option per
`provider.compats`. Choosing the default clears the column; the select is disabled
while a write is in flight.

## Streaming rules

1. `stream()` yields text events only for non-empty deltas.
2. A tool call yields one `tool_call_start` once its id and name are both known,
   then one `tool_call_delta` per argument fragment. A fragment carries the call
   id, never the upstream's own index: that index dies inside the adapter. A
   fragment that arrives before the call can be named is held, then flushed
   after the start.
3. Yield `usage` as soon as the provider reports it. The gateway keeps the last
   value it saw and writes one usage chunk at the end.
4. Yield exactly one `finish` before returning, even when the provider omitted a
   reason; use `null`. A turn that called a tool finishes as `tool_calls`, unless
   the upstream said `length` or `content_filter`: a truncated call stayed
   truncated.
5. A provider error frame throws `UpstreamError`. The gateway sends an SSE error
   object and `[DONE]`, records the failure, and closes.
6. Respect `input.signal`. The gateway aborts it when the client disconnects, and
   records the attempt as `aborted`.

TTFT is measured by the gateway at the first output of any kind, text or tool
call. Adapters do not measure time, and non-streaming requests have no TTFT.

## Adding a kind

1. For a generic wire, add the literal to `GENERIC_PROVIDER_KINDS` in
   `src/shared/providers.ts`. For a built-in, add it to
   `BUILT_IN_PROVIDER_KINDS`, add its name, slug, and base URL to
   `BUILT_IN_PROVIDERS`, and add its label to `PROVIDER_KIND_LABELS`. A built-in
   also needs its three entries in `src/server/providers/endpoints.ts`
   (`PROVIDER_ENDPOINT_SPECS`, `PROVIDER_MOUNTS`, `DEFAULT_PROVIDER_ENDPOINTS`),
   its `endpoint("<kind>")` row in `resolveProviders` in `src/server/config.ts`,
   and its settings schema in `src/server/settings.ts`. Each is a
   `Record<BuiltInProviderKind, ...>` or a slice of one, so the type checker names
   the ones you skip.
2. Create `src/server/providers/<kind>/index.ts` with the definition, annotated
   with its own kind, and declare one route per wire it speaks. An
   OpenAI-compatible kind builds its chat adapter with `bearerAdapter("<kind>")`,
   or with `chatAdapter({ kind, label, headers })` when the wire needs its own
   headers. The other wires take `anthropicAdapter({ kind, label, headers })`,
   `googleAdapter({ kind, label, headers })`, and
   `responsesAdapter({ kind, label, headers })`. Add a `mount` for a wire that
   sits under a path of the base URL, and set `defaultCompat` with `always(...)`
   unless the choice depends on the model. Add an `OAuthConnector`, a
   `ProviderCatalog`, or a `CredentialRenewer` when the provider has one.
3. Register the definition in `genericDefinitions` or `builtInDefinitions` in
   `src/server/providers/registry.ts`. Both `satisfies` records report a missing
   entry, a wrong kind for the key, and a built-in without its `builtIn`
   settings.
4. Add a logo path to `LOGO_PATHS` and a base URL to `PLACEHOLDERS` in the
   client. The client's `Record<ProviderKind, ...>` tables fail until both exist.
5. Add the fake upstream routes and the checks that prove each capability: one
   streaming or non-streaming text/usage assertion per wire, plus one for every
   catalog, login, or renewal. The fake verifies the auth header too.
6. Run `bun run check && bun run test && bun run build && bun run smoke`.

No database migration is needed for a new kind: `providers.kind` is text and its
TypeScript type comes from `ProviderKind`. A credential row carries an
`auth_mode` column and a sealed bundle, so an API-key kind and an OAuth kind use
the same `provider_credentials` shape. `origin` separates a seeded built-in from a custom row. The
dashboard's kind picker, the add dialog, and the provider logo table read the
generic and built-in lists, so a new kind appears once it has a path in
`./src/client/components/provider-logo.tsx`.

## OAuth built-ins

Kilo Code and Nous Portal log in with a device code. A definition with an
`oauth` connector serves the `/api/providers/:id/oauth/{start,poll}` routes;
without one, both routes answer 400. The dashboard shows the **Connection** tab
when the kind's `authModes` includes `oauth`, so a new OAuth kind needs no client
branch.

The connector contract lives in `src/server/providers/types.ts`:

```ts
export interface OAuthConnector {
  start(signal: AbortSignal): Promise<DeviceLogin>;
  poll(code: string, signal: AbortSignal): Promise<DevicePollResult>;
}
```

`src/server/providers/kilocode/oauth.ts` and
`src/server/providers/nous/oauth.ts` implement it. The API keeps the device code
server-side, keyed by user and provider; the start response returns only the
short user code and the verification URL. The poll appends a credential with
`addOAuthCredential`, which seals the OAuth bundle and records `auth_mode =
"oauth"` on that row. An API key added later is another credential in the chain,
so the gateway can fall from the token to the key or the other way round, except
for Nous Portal, whose definition lists only `oauth` and whose credential routes
reject a key with `unsupported_mode`. A built-in provider's row is seeded before
login, so the Connection tab works on the first visit.

The connector returns the portal's poll interval with the code, and the dashboard
polls at that interval. Nous Portal's login posts `client_id=hermes-cli` and
`scope=inference:invoke` to `/api/oauth/device/code` and polls
`/api/oauth/token` with the device grant.
A 400 `authorization_pending` or `slow_down` is a pending poll; `expired_token`
or `access_denied` is an `invalid_request`. The token response supplies the
access token, the rotating refresh token, and `expires_in`, which become the
credential's `expiresAt`. A token without `expires_in` is a protocol error.

An OAuth connector that needs an account identifier should look it up during
`poll` and return it in the bundle, as Kilo Code does with `organizationId`. The
adapter then decides whether that identifier becomes a header.

CodeBuddy hands the login to the browser instead of showing a code. Its start
posts to `/v2/plugin/auth/state` and the response already carries the URL the user
should open, so the connector returns an empty `userCode`, and the dashboard
renders the handoff copy with the Open button rather than a code block. The poll
reads `/v2/plugin/auth/token` until the envelope stops answering `11217`, then
looks the account up by uid and stores it as `organizationId`, which becomes the
`X-User-Id` and `X-Userinfo` headers. A chat request also carries fresh
`X-Conversation-Id`, `X-Conversation-Request-Id`, and
`X-Conversation-Message-Id` headers, because the endpoint answers a request
without all three as code 11128. The endpoint also requires the first message to
carry the `system` role, and the shared adapter forwards the client's messages
unchanged, so a client that sends no system prompt gets that error instead. There is no model endpoint to read: the catalog is the CLI's
own product manifest, so `models.ts` answers it in code, and every row
imports unpriced because CodeBuddy bills credits rather than dollars.

## OAuth renewal

A definition may carry a `CredentialRenewer` beside its connector:

```ts
export type CredentialRenewal = {
  readonly credential: OAuthCredential;
  readonly signal: AbortSignal;
};

export interface CredentialRenewer {
  due(credential: OAuthCredential, now: number): boolean;
  renew(input: CredentialRenewal): Promise<Credential>;
}
```

`chat.ts` resolves each attempt's credential through `freshCredential`
(`src/server/providers/refresh.ts`) instead of reading it directly. That function
returns the stored credential unchanged unless the definition has a renewer, the
credential is OAuth, the renewer reports it due, and the attempt names a
credential row. Otherwise it renews once per row:

1. A map keyed by credential id is the single-flight slot. Every request that
   arrives while a renewal is in flight awaits the same promise, so a burst of
   chats rotates the refresh token once.
2. Inside the slot it re-reads the row by id. If the sealed value moved, another
   request already renewed it, and that stored credential is returned as is.
3. It calls `renew` with `AbortSignal.timeout(15_000)`, seals the result, and
   writes it with a compare-and-swap:
   `UPDATE provider_credentials SET credential = ?, auth_mode = 'oauth' WHERE id = ? AND credential = ?`.
   A lost race falls back to the stored row; a deleted row is an `auth` error.
4. If `renew` throws, it re-reads the row once. When the sealed value moved,
   another process already renewed, so the request continues with the stored
   credential. Otherwise the error is an `auth` failure: the gateway records the
   attempt and falls through to the next credential rather than sending a token
   the provider has already rejected.

Nous Portal's renewer is `src/server/providers/nous/renewal.ts`. It reports a
credential due 120 seconds before `expiresAt`, posts `grant_type=refresh_token`
with the refresh token in `x-nous-refresh-token`, stores the rotated token the
response carries, and maps a 400 `invalid_grant` to the "connection expired;
connect it again" auth error. A credential with no refresh token cannot renew and
fails the same way.

## Contract tests

The smoke run is the adapter conformance suite. It boots the compiled binary,
points one custom provider of each generic wire at a local fake upstream, checks
that the ten built-in rows were seeded with their auth modes and catalogs, drives
the gateway with a gateway key, and reads the analytics row back. That covers key
decryption, header construction, request translation, non-stream parsing, SSE
parsing, usage extraction, finish normalization, TTFT, and tokens-per-second.

The built-in checks go through fake catalog, pricing, and device-auth servers.
They import each catalog: one keyed with null prices, one keyed with a ratio join,
one keyed with a published price table, one public with per-token prices, one
public with per-million-token prices, and one public id list that must intersect a
built-in table. OpenCode Go answers one chat on each of its four wires, Zro one on
each of its two, and a hand-added undocumented model is a 400 with no upstream
request. They approve both device logins, prove Nous
Portal rejects an API key, call the gateway with each credential, renew a Nous
token under two concurrent chats and assert exactly one refresh with no replayed
refresh token, prove a spent refresh token and a credential without one are
`auth` failures, and prove a built-in row cannot be added, edited, removed, or
seeded twice.

Adapters whose wire differs in a way the fake does not model (for example, a
provider that sends usage only on a final event) should extend the fake and add
a focused check rather than mock the adapter in a unit test.
