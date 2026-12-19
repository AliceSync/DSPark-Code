export type Api = 'chat' | 'responses' | 'completions';
export const generationPaths = {
  chat: 'chat/completions',
  responses: 'responses',
  completions: 'completions',
} as const satisfies Record<Api, string>;

export type FimTemplate = 'auto' | 'plain' | 'qwen' | 'mellum' | 'seed';
export type PromptStyle = 'chat' | Exclude<FimTemplate, 'auto'>;

// IDs are opaque strings, never URL paths, commands or Markdown.
export function isModelId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 256 && /^[\p{L}\p{M}\p{N}_.:+@/-]+$/u.test(id);
}

export function shortName(id: string) {
  if (!isModelId(id)) return '选择模型';
  return id.length > 32 ? '…' + Array.from(id).slice(-30).join('') : id;
}

export function promptStyle(model: string, api: Api = 'chat', template: FimTemplate = 'auto'): PromptStyle {
  if (api !== 'completions') return 'chat';
  if (template !== 'auto') return template;
  if (/mellum/i.test(model)) return 'mellum';
  if (/seed[-_]?coder/i.test(model)) return 'seed';
  if (/qwen.*coder/i.test(model)) return 'qwen';
  return 'plain';
}
