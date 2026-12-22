// Pure model metadata (pricing, context window, owning provider). No runtime imports so it can be unit-tested.
// Prices are USD per 1M tokens. Entries with verified: false must be checked against the vendor price page.

export type CatalogProvider = 'GEMINI' | 'OPENAI' | 'ANTHROPIC' | 'GROQ' | 'OPENAI_COMPATIBLE';

export interface ModelPricing {
  provider: CatalogProvider;
  inPer1M: number;
  outPer1M: number;
  contextTokens: number;
  verified: boolean;
}

export const MODEL_CATALOG: Record<string, ModelPricing> = {
  // OpenAI
  'gpt-4o-mini': { provider: 'OPENAI', inPer1M: 0.15, outPer1M: 0.6, contextTokens: 128000, verified: true },
  'gpt-4o': { provider: 'OPENAI', inPer1M: 2.5, outPer1M: 10, contextTokens: 128000, verified: true },
  'gpt-4.1-mini': { provider: 'OPENAI', inPer1M: 0.4, outPer1M: 1.6, contextTokens: 1047576, verified: true },
  'o3-mini': { provider: 'OPENAI', inPer1M: 1.1, outPer1M: 4.4, contextTokens: 200000, verified: true },
  // Anthropic
  'claude-sonnet-4-20250514': { provider: 'ANTHROPIC', inPer1M: 3, outPer1M: 15, contextTokens: 200000, verified: true },
  'claude-3-5-haiku-20241022': { provider: 'ANTHROPIC', inPer1M: 0.8, outPer1M: 4, contextTokens: 200000, verified: true },
  // Groq
  'llama-3.3-70b-versatile': { provider: 'GROQ', inPer1M: 0.59, outPer1M: 0.79, contextTokens: 128000, verified: true },
  'llama-3.1-8b-instant': { provider: 'GROQ', inPer1M: 0.05, outPer1M: 0.08, contextTokens: 128000, verified: true },
  // ai_generated_code: Verified Google Gemini 2.5 API model IDs & pricing (legacy 3.x aliases retained for backwards compatibility)
  'gemini-2.5-flash-lite': { provider: 'GEMINI', inPer1M: 0.1, outPer1M: 0.4, contextTokens: 1000000, verified: true },
  'gemini-2.5-flash': { provider: 'GEMINI', inPer1M: 0.3, outPer1M: 2.5, contextTokens: 1000000, verified: true },
  'gemini-2.5-pro': { provider: 'GEMINI', inPer1M: 1.25, outPer1M: 10, contextTokens: 1000000, verified: true },
  'gemini-3.5-flash-lite': { provider: 'GEMINI', inPer1M: 0.15, outPer1M: 0.6, contextTokens: 1000000, verified: false },
  'gemini-3.5-flash': { provider: 'GEMINI', inPer1M: 0.35, outPer1M: 1.05, contextTokens: 1000000, verified: false },
  'gemini-3.8-flash': { provider: 'GEMINI', inPer1M: 0.35, outPer1M: 1.05, contextTokens: 1000000, verified: false },
  'gemini-3.8-pro': { provider: 'GEMINI', inPer1M: 2.5, outPer1M: 10, contextTokens: 1000000, verified: false },
};

/** Used for models not in the catalog. Deliberately expensive and small so unknown models never look cheap. */
export const UNKNOWN_MODEL_PRICING: Omit<ModelPricing, 'provider'> = {
  inPer1M: 2.5,
  outPer1M: 10,
  contextTokens: 32000,
  verified: false,
};

export function getModelPricing(model: string): { pricing: Omit<ModelPricing, 'provider'> & { provider?: CatalogProvider }; known: boolean } {
  const entry = MODEL_CATALOG[(model || '').trim()];
  if (entry) return { pricing: entry, known: true };
  return { pricing: UNKNOWN_MODEL_PRICING, known: false };
}

export function estimateModelCostUsd(model: string, promptTokens: number, completionTokens: number): number {
  const { pricing } = getModelPricing(model);
  const cost = (promptTokens / 1_000_000) * pricing.inPer1M + (completionTokens / 1_000_000) * pricing.outPer1M;
  return Number(cost.toFixed(6));
}

/**
 * Whether a model name can belong to a provider. Known catalog models are checked exactly;
 * unknown names are checked by naming convention. Groq and OpenAI-compatible hosts serve arbitrary names.
 */
export function modelMatchesProvider(provider: CatalogProvider, model: string): boolean {
  const name = (model || '').trim();
  if (!name) return false;
  const known = MODEL_CATALOG[name];
  if (known) return known.provider === provider;
  if (provider === 'GEMINI') return /^gemini/i.test(name);
  if (provider === 'OPENAI') return /^(gpt-|o\d|chatgpt-)/i.test(name);
  if (provider === 'ANTHROPIC') return /^claude/i.test(name);
  return true;
}

/**
 * False only when the model is known and its context window is too small for the prompt.
 * Unknown models are allowed through, because their limits are not known to us.
 */
export function routeFitsContext(model: string, neededTokens: number): boolean {
  const { pricing, known } = getModelPricing(model);
  return !known || pricing.contextTokens >= neededTokens;
}
