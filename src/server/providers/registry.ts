import {
  BUILT_IN_PROVIDER_KINDS,
  COMPATIBILITIES,
  type Compat,
  type ProviderKind,
} from "../../shared/providers";
import { TAG_SLUG } from "../../shared/slugs";
import { anthropic } from "./anthropic";
import { codebuddy } from "./codebuddy";
import { google } from "./google";
import { hyper } from "./hyper";
import { kilocode } from "./kilocode";
import { logits } from "./logits";
import { nous } from "./nous";
import { opencode } from "./opencode";
import { openai } from "./openai";
import { river } from "./river";
import { tokenharbor } from "./tokenharbor";
import { yeta } from "./yeta";
import { zro } from "./zro";
import type {
  BuiltInProviderDefinition,
  BuiltInProviderDefinitions,
  GenericProviderDefinitions,
  ProviderDefinitionRecord,
} from "./types";

const genericDefinitions = {
  anthropic,
  openai,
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

export function compatsOf(kind: ProviderKind): Compat[] {
  const routes = definitionFor(kind).routes;

  return COMPATIBILITIES.filter((compat) => routes[compat] !== undefined);
}

export const builtInProviders: readonly BuiltInProviderDefinition[] = BUILT_IN_PROVIDER_KINDS.map(
  (kind) => definitionFor(kind),
);

export const reservedProviderSlugs: ReadonlySet<string> = new Set([
  TAG_SLUG,
  ...builtInProviders.map((definition) => definition.builtIn.slug),
]);
