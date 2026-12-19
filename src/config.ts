import type * as v from 'vscode';
import { isModelId, type Api, type FimTemplate } from './api/models';

export type Settings = {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  api?: Api;
  fimTemplate?: FimTemplate;
  languageModels?: Record<string, string>;
  enable?: Record<string, boolean>;
  exclude?: string[];
  retrieval?: boolean;
  nextEdit?: { enabled?: boolean; crossFile?: boolean; model?: string };
};

export function userSettings(api: typeof v): Settings {
  // inspect() avoids merging address, key or policy from a repository's settings.
  return api.workspace.getConfiguration().inspect<Settings>('dspark.config')?.globalValue ?? {};
}
export function languageEnabled(input: Settings, lang: string) {
  const flags = input.enable;
  if (flags && Object.hasOwn(flags, lang)) return flags[lang] === true;
  return flags?.['*'] ?? true;
}
export function preferred(input: Settings, lang: string) {
  const id = input.languageModels?.[lang] ?? input.model;
  return isModelId(id) ? id : '';
}

export async function writeSettings(api: typeof v, patch: Partial<Settings>) {
  const updated = { ...userSettings(api), ...patch };
  for (const key of Object.keys(updated) as (keyof Settings)[])
    if (updated[key] === undefined) delete updated[key];
  await api.workspace.getConfiguration().update('dspark.config', updated, api.ConfigurationTarget.Global);
}
