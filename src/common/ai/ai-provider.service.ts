import { prisma } from '../prisma';
import { env } from '../../config/env';
import { encryptSensitiveValue, decryptSensitiveValue } from '../crypto';
import { assertSafeExternalUrl } from '../security/ssrf';
import { estimateModelCostUsd } from './ai-model-catalog';
import { AiProviderHttpError, parseRetryAfterMs } from './ai-retry';

export type AiProviderType =
  | 'GEMINI'
  | 'OPENAI'
  | 'ANTHROPIC'
  | 'GROQ'
  | 'OPENAI_COMPATIBLE';

export type AiKeySource = 'ORG_DB' | 'ENV' | 'NONE';

export interface AiProviderCatalogEntry {
  provider: AiProviderType;
  label: string;
  defaultModel: string;
  suggestedModels: string[];
  requiresBaseUrl: boolean;
  keyPlaceholder: string;
}

export const AI_PROVIDER_CATALOG: AiProviderCatalogEntry[] = [
  {
    provider: 'GEMINI',
    label: 'Google Gemini',
    defaultModel: 'gemini-2.5-flash',
    suggestedModels: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro'],
    requiresBaseUrl: false,
    keyPlaceholder: 'AIzaSy...',
  },
  {
    provider: 'OPENAI',
    label: 'OpenAI (GPT)',
    defaultModel: 'gpt-4o-mini',
    suggestedModels: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'o3-mini'],
    requiresBaseUrl: false,
    keyPlaceholder: 'sk-proj-...',
  },
  {
    provider: 'ANTHROPIC',
    label: 'Anthropic Claude',
    defaultModel: 'claude-sonnet-4-20250514',
    suggestedModels: ['claude-sonnet-4-20250514', 'claude-3-5-haiku-20241022'],
    requiresBaseUrl: false,
    keyPlaceholder: 'sk-ant-...',
  },
  {
    provider: 'GROQ',
    label: 'Groq (Llama / Mixtral)',
    defaultModel: 'llama-3.3-70b-versatile',
    suggestedModels: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    requiresBaseUrl: false,
    keyPlaceholder: 'gsk_...',
  },
  {
    provider: 'OPENAI_COMPATIBLE',
    label: 'Custom OpenAI-Compatible',
    defaultModel: 'gpt-4o-mini',
    suggestedModels: ['gpt-4o-mini', 'llama3.1', 'deepseek-chat'],
    requiresBaseUrl: true,
    keyPlaceholder: 'sk-... (or custom token)',
  },
];

export interface ResolvedAiConfig {
  provider: AiProviderType | 'NONE';
  apiKey: string | null;
  model: string;
  baseUrl?: string | null;
  source: AiKeySource;
}

export interface ProviderStatusItem {
  provider: AiProviderType;
  label: string;
  isActive: boolean; // connected: key stored and usable
  isDefault: boolean; // default for non-review AI features
  configured: boolean;
  maskedKey: string | null;
  model: string;
  suggestedModels: string[];
  baseUrl: string | null;
  requiresBaseUrl: boolean;
  keyPlaceholder: string;
  lastTestedAt: Date | null;
  lastTestStatus: string | null;
}

export interface TenantAiConfigStatus {
  configured: boolean;
  activeProvider: AiProviderType | 'NONE';
  source: AiKeySource;
  model: string;
  maskedKey: string | null;
  providers: ProviderStatusItem[];
}

export interface AiGenerateOptions {
  orgId?: string;
  systemInstruction?: string;
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  overrideProvider?: AiProviderType;
  overrideApiKey?: string;
  overrideModel?: string;
  overrideBaseUrl?: string;
}

function maskKey(key: string): string {
  if (!key || key.length < 10) return '****';
  return `${key.slice(0, 6)}...${key.slice(-4)}`;
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
  }
  return trimmed;
}

export class AiProviderService {
  private static readonly GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
  private static readonly OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
  private static readonly GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
  private static readonly ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

  public static getCatalogEntry(provider: AiProviderType): AiProviderCatalogEntry {
    return AI_PROVIDER_CATALOG.find((c) => c.provider === provider) || AI_PROVIDER_CATALOG[0];
  }

  public static async resolveConfig(orgId?: string): Promise<ResolvedAiConfig> {
    if (orgId) {
      // Default provider first; otherwise any connected provider (most recently updated)
      const activeCfg = await prisma.organizationAiConfig.findFirst({
        where: { orgId, isActive: true },
        orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }],
      });

      if (activeCfg?.apiKeyEncrypted) {
        try {
          const decrypted = decryptSensitiveValue(activeCfg.apiKeyEncrypted).trim();
          if (decrypted.length > 5) {
            return {
              provider: activeCfg.provider as AiProviderType,
              apiKey: decrypted,
              model: activeCfg.model,
              baseUrl: activeCfg.baseUrl,
              source: 'ORG_DB',
            };
          }
        } catch (err) {
          console.warn('Failed to decrypt org AI API key, falling back:', err);
        }
      }
    }

    const envKey = (env.GEMINI_API_KEY || '').trim();
    if (envKey.length > 10) {
      return {
        provider: 'GEMINI',
        apiKey: envKey,
        model: env.GEMINI_MODEL || 'gemini-3.8-flash',
        source: 'ENV',
      };
    }

    return {
      provider: 'NONE',
      apiKey: null,
      model: env.GEMINI_MODEL || 'gemini-3.8-flash',
      source: 'NONE',
    };
  }

  public static async getOrgConfigStatus(orgId: string): Promise<TenantAiConfigStatus> {
    const [resolved, rows] = await Promise.all([
      this.resolveConfig(orgId),
      prisma.organizationAiConfig.findMany({ where: { orgId } }),
    ]);

    const rowMap = new Map(rows.map((r) => [r.provider, r]));

    const providers: ProviderStatusItem[] = AI_PROVIDER_CATALOG.map((cat) => {
      const row = rowMap.get(cat.provider);
      let maskedKey: string | null = null;
      let configured = false;

      if (row?.apiKeyEncrypted) {
        try {
          const dec = decryptSensitiveValue(row.apiKeyEncrypted).trim();
          if (dec.length > 5) {
            configured = true;
            maskedKey = maskKey(dec);
          }
        } catch {
          configured = false;
        }
      }

      return {
        provider: cat.provider,
        label: cat.label,
        isActive: Boolean(row?.isActive && configured),
        isDefault: Boolean(row?.isDefault && configured),
        configured,
        maskedKey,
        model: row?.model || cat.defaultModel,
        suggestedModels: cat.suggestedModels,
        baseUrl: row?.baseUrl || null,
        requiresBaseUrl: cat.requiresBaseUrl,
        keyPlaceholder: cat.keyPlaceholder,
        lastTestedAt: row?.lastTestedAt || null,
        lastTestStatus: row?.lastTestStatus || null,
      };
    });

    return {
      configured: Boolean(resolved.apiKey),
      activeProvider: resolved.provider,
      source: resolved.source,
      model: resolved.model,
      maskedKey: resolved.apiKey ? maskKey(resolved.apiKey) : null,
      providers,
    };
  }

  public static async saveOrgConfig(
    orgId: string,
    input: {
      provider: AiProviderType;
      apiKey?: string | null;
      model?: string;
      baseUrl?: string | null;
      setActive?: boolean;
    }
  ): Promise<TenantAiConfigStatus> {
    const cat = this.getCatalogEntry(input.provider);
    const existing = await prisma.organizationAiConfig.findUnique({
      where: { orgId_provider: { orgId, provider: input.provider } },
    });

    let apiKeyEncrypted = existing?.apiKeyEncrypted ?? null;
    if (input.apiKey !== undefined) {
      const trimmed = (input.apiKey || '').trim();
      apiKeyEncrypted = trimmed === '' ? null : encryptSensitiveValue(trimmed);
    }

    const model = (input.model || existing?.model || cat.defaultModel).trim();
    const baseUrl = input.baseUrl !== undefined ? (input.baseUrl?.trim() || null) : existing?.baseUrl ?? null;
    // ai_generated_code: Validate custom AI endpoint baseUrl against SSRF before persisting
    if (baseUrl) {
      await assertSafeExternalUrl(baseUrl);
    }
    // Connected = usable key stored. Several providers can be connected at once.
    const connected = Boolean(apiKeyEncrypted);
    // Saving a key makes this provider the org default unless setActive is explicitly false
    const makeDefault = connected && (input.setActive ?? true);
    const nextDefault = !connected ? false : makeDefault ? true : Boolean(existing?.isDefault);

    await prisma.$transaction(async (tx) => {
      if (makeDefault) {
        await tx.organizationAiConfig.updateMany({
          where: { orgId, isDefault: true },
          data: { isDefault: false },
        });
      }

      await tx.organizationAiConfig.upsert({
        where: { orgId_provider: { orgId, provider: input.provider } },
        create: {
          orgId,
          provider: input.provider,
          apiKeyEncrypted,
          model,
          baseUrl,
          isActive: connected,
          isDefault: nextDefault,
        },
        update: {
          apiKeyEncrypted,
          model,
          baseUrl,
          isActive: connected,
          isDefault: nextDefault,
        },
      });
    });

    return this.getOrgConfigStatus(orgId);
  }

  public static async activateProvider(
    orgId: string,
    provider: AiProviderType
  ): Promise<TenantAiConfigStatus> {
    const target = await prisma.organizationAiConfig.findUnique({
      where: { orgId_provider: { orgId, provider } },
    });

    if (!target?.apiKeyEncrypted) {
      throw new Error(`No API key saved for ${provider}. Save a key first.`);
    }

    // Connected providers stay connected; only the default changes
    await prisma.$transaction(async (tx) => {
      await tx.organizationAiConfig.updateMany({
        where: { orgId, isDefault: true },
        data: { isDefault: false },
      });
      await tx.organizationAiConfig.update({
        where: { id: target.id },
        data: { isActive: true, isDefault: true },
      });
    });

    return this.getOrgConfigStatus(orgId);
  }

  private static async resolveForCall(options: AiGenerateOptions): Promise<ResolvedAiConfig> {
    if (options.overrideApiKey?.trim()) {
      const provider = options.overrideProvider || 'GEMINI';
      const cat = this.getCatalogEntry(provider);
      return {
        provider,
        apiKey: options.overrideApiKey.trim(),
        model: options.overrideModel?.trim() || cat.defaultModel,
        baseUrl: options.overrideBaseUrl?.trim() || null,
        source: 'ORG_DB',
      };
    }

    if (options.overrideProvider && options.orgId) {
      const row = await prisma.organizationAiConfig.findUnique({
        where: { orgId_provider: { orgId: options.orgId, provider: options.overrideProvider } },
      });
      if (row?.apiKeyEncrypted) {
        const dec = decryptSensitiveValue(row.apiKeyEncrypted).trim();
        return {
          provider: row.provider as AiProviderType,
          apiKey: dec,
          model: options.overrideModel?.trim() || row.model,
          baseUrl: options.overrideBaseUrl?.trim() || row.baseUrl,
          source: 'ORG_DB',
        };
      }
      // A route that names a provider must never silently run on the default provider instead
      throw new Error(`No API key saved for ${options.overrideProvider}. Save a key first.`);
    }

    return this.resolveConfig(options.orgId);
  }

  public static async generateText(
    prompt: string,
    options: AiGenerateOptions = {}
  ): Promise<{
    text: string;
    model: string;
    provider: AiProviderType;
    source: AiKeySource;
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  } | null> {
    return this.executeCompletion(prompt, false, options);
  }

  public static async generateJson<T>(
    prompt: string,
    options: AiGenerateOptions = {}
  ): Promise<{
    data: T;
    model: string;
    provider: AiProviderType;
    source: AiKeySource;
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  } | null> {
    const res = await this.executeCompletion(prompt, true, options);
    if (!res) return null;
    const cleaned = stripJsonFences(res.text);
    const parsed = JSON.parse(cleaned) as T;
    return {
      data: parsed,
      model: res.model,
      provider: res.provider,
      source: res.source,
      usage: res.usage,
    };
  }

  private static async executeCompletion(
    prompt: string,
    jsonMode: boolean,
    options: AiGenerateOptions
  ): Promise<{
    text: string;
    model: string;
    provider: AiProviderType;
    source: AiKeySource;
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  } | null> {
    const resolved = await this.resolveForCall(options);
    if (!resolved.apiKey || resolved.provider === 'NONE') return null;

    const provider = resolved.provider;
    const model = options.overrideModel?.trim() || resolved.model;
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs || 35000;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      if (provider === 'GEMINI') {
        const url = `${this.GEMINI_BASE_URL}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(resolved.apiKey)}`;
        const body: Record<string, any> = {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: options.temperature ?? (jsonMode ? 0.2 : 0.3),
            ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
            ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}),
          },
        };
        if (options.systemInstruction) {
          body.systemInstruction = { parts: [{ text: options.systemInstruction }] };
        }
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify(body),
        });
        if (!resp.ok) {
          throw new AiProviderHttpError('Gemini', resp.status, await resp.text(), parseRetryAfterMs(resp.headers.get('retry-after')));
        }
        const data: any = await resp.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) throw new Error('Gemini returned empty content');
        const um = data?.usageMetadata;
        const usage = um
          ? {
              promptTokens: Number(um.promptTokenCount || 0),
              completionTokens: Number(um.candidatesTokenCount || 0),
              totalTokens: Number(um.totalTokenCount || (um.promptTokenCount || 0) + (um.candidatesTokenCount || 0)),
            }
          : undefined;
        return { text, model, provider, source: resolved.source, usage };
      }

      if (provider === 'ANTHROPIC') {
        const body: Record<string, any> = {
          model,
          max_tokens: options.maxOutputTokens || 2048,
          temperature: options.temperature ?? (jsonMode ? 0.2 : 0.3),
          messages: [{ role: 'user', content: jsonMode ? `${prompt}\n\nRespond with valid JSON only.` : prompt }],
        };
        if (options.systemInstruction) {
          body.system = options.systemInstruction;
        }
        const resp = await fetch(this.ANTHROPIC_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': resolved.apiKey,
            'anthropic-version': '2023-06-01',
          },
          signal: controller.signal,
          body: JSON.stringify(body),
        });
        if (!resp.ok) {
          throw new AiProviderHttpError('Anthropic', resp.status, await resp.text(), parseRetryAfterMs(resp.headers.get('retry-after')));
        }
        const data: any = await resp.json();
        const text = data?.content?.[0]?.text;
        if (!text) throw new Error('Anthropic returned empty content');
        const au = data?.usage;
        const usage = au
          ? {
              promptTokens: Number(au.input_tokens || 0),
              completionTokens: Number(au.output_tokens || 0),
              totalTokens: Number(au.input_tokens || 0) + Number(au.output_tokens || 0),
            }
          : undefined;
        return { text, model, provider, source: resolved.source, usage };
      }

      // OPENAI, GROQ, OPENAI_COMPATIBLE
      let endpoint = this.OPENAI_URL;
      if (provider === 'GROQ') {
        endpoint = this.GROQ_URL;
      } else if (provider === 'OPENAI_COMPATIBLE') {
        if (!resolved.baseUrl) {
          throw new Error('Base URL is required for custom OpenAI-compatible provider');
        }
        // ai_generated_code: Validate custom OpenAI-compatible endpoint against SSRF before outbound request
        await assertSafeExternalUrl(resolved.baseUrl);
        endpoint = `${resolved.baseUrl.replace(/\/$/, '')}/chat/completions`;
      }

      const messages: Array<{ role: string; content: string }> = [];
      if (options.systemInstruction) {
        messages.push({ role: 'system', content: options.systemInstruction });
      }
      messages.push({ role: 'user', content: prompt });

      const body: Record<string, any> = {
        model,
        messages,
        temperature: options.temperature ?? (jsonMode ? 0.2 : 0.3),
        ...(options.maxOutputTokens ? { max_tokens: options.maxOutputTokens } : {}),
        ...(jsonMode && (provider === 'OPENAI' || provider === 'GROQ')
          ? { response_format: { type: 'json_object' } }
          : {}),
      };

      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${resolved.apiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify(body),
      });
      if (!resp.ok) {
        throw new AiProviderHttpError(provider, resp.status, await resp.text(), parseRetryAfterMs(resp.headers.get('retry-after')));
      }
      const data: any = await resp.json();
      const text = data?.choices?.[0]?.message?.content;
      if (!text) throw new Error(`${provider} returned empty content`);
      const ou = data?.usage;
      const usage = ou
        ? {
            promptTokens: Number(ou.prompt_tokens || 0),
            completionTokens: Number(ou.completion_tokens || 0),
            totalTokens: Number(ou.total_tokens || (ou.prompt_tokens || 0) + (ou.completion_tokens || 0)),
          }
        : undefined;
      return { text, model, provider, source: resolved.source, usage };
    } finally {
      clearTimeout(timeout);
    }
  }

  public static async testConnection(
    orgId?: string,
    override?: {
      provider?: AiProviderType;
      apiKey?: string;
      model?: string;
      baseUrl?: string;
    }
  ): Promise<{
    ok: boolean;
    provider: AiProviderType | 'NONE';
    model: string;
    source: AiKeySource;
    latencyMs: number;
    message: string;
  }> {
    const started = Date.now();
    const resolved = await this.resolveForCall({
      orgId,
      overrideProvider: override?.provider,
      overrideApiKey: override?.apiKey,
      overrideModel: override?.model,
      overrideBaseUrl: override?.baseUrl,
    });

    if (!resolved.apiKey || resolved.provider === 'NONE') {
      return {
        ok: false,
        provider: resolved.provider,
        model: resolved.model,
        source: 'NONE',
        latencyMs: Date.now() - started,
        message: 'No AI API key configured for this tenant.',
      };
    }

    try {
      const res = await this.generateText('Reply with exactly: OK', {
        orgId,
        overrideProvider: override?.provider,
        overrideApiKey: override?.apiKey,
        overrideModel: override?.model || resolved.model,
        overrideBaseUrl: override?.baseUrl,
        temperature: 0,
        maxOutputTokens: 16,
        timeoutMs: 30000,
      });

      const latencyMs = Date.now() - started;
      if (orgId && !override?.apiKey && resolved.source === 'ORG_DB') {
        await prisma.organizationAiConfig
          .updateMany({
            where: { orgId, provider: resolved.provider },
            data: { lastTestedAt: new Date(), lastTestStatus: 'OK' },
          })
          .catch(() => {});
      }

      return {
        ok: Boolean(res?.text),
        provider: resolved.provider,
        model: resolved.model,
        source: resolved.source,
        latencyMs,
        message: `Connected to ${resolved.provider} (${resolved.model}) in ${latencyMs}ms.`,
      };
    } catch (err: any) {
      if (orgId && !override?.apiKey && resolved.source === 'ORG_DB') {
        await prisma.organizationAiConfig
          .updateMany({
            where: { orgId, provider: resolved.provider },
            data: { lastTestedAt: new Date(), lastTestStatus: 'FAILED' },
          })
          .catch(() => {});
      }
      const isAbort = err?.name === 'AbortError' || /aborted/i.test(err?.message || '');
      return {
        ok: false,
        provider: resolved.provider,
        model: resolved.model,
        source: resolved.source,
        latencyMs: Date.now() - started,
        message: isAbort
          ? `${resolved.provider} (${resolved.model}) timed out after 30s — provider may be experiencing high demand.`
          : err?.message || `${resolved.provider} connection failed.`,
      };
    }
  }

  // ai_generated_code: Record per-org AI token & USD spend into AiUsageLog
  public static async recordUsage(params: {
    orgId?: string;
    userId?: string;
    module: string;
    provider: string;
    model: string;
    promptTokens?: number;
    completionTokens?: number;
  }): Promise<void> {
    if (!params.orgId) return;
    const promptTokens = Math.max(0, Math.round(params.promptTokens || 0));
    const completionTokens = Math.max(0, Math.round(params.completionTokens || 0));
    const estimatedCostUsd = estimateModelCostUsd(params.model, promptTokens, completionTokens);
    await prisma.aiUsageLog
      .create({
        data: {
          orgId: params.orgId,
          userId: params.userId || null,
          module: params.module,
          provider: params.provider,
          model: params.model,
          promptTokens,
          completionTokens,
          estimatedCostUsd,
        },
      })
      .catch(() => {});
  }

  // ai_generated_code: Enforce optional per-org monthly AI USD/token guardrails
  public static async checkOrgBudget(orgId?: string): Promise<{ allowed: boolean; spentUsd: number; usedTokens: number; budgetUsd: number | null; tokenLimit: number | null }> {
    if (!orgId) {
      return { allowed: true, spentUsd: 0, usedTokens: 0, budgetUsd: null, tokenLimit: null };
    }
    const startOfMonth = new Date();
    startOfMonth.setUTCDate(1);
    startOfMonth.setUTCHours(0, 0, 0, 0);

    const [org, agg] = await Promise.all([
      prisma.organization.findUnique({
        where: { id: orgId },
        select: { monthlyAiBudgetUsd: true, monthlyAiTokenLimit: true },
      }),
      prisma.aiUsageLog.aggregate({
        where: { orgId, createdAt: { gte: startOfMonth } },
        _sum: { promptTokens: true, completionTokens: true, estimatedCostUsd: true },
      }),
    ]);

    const spentUsd = Number((agg._sum.estimatedCostUsd || 0).toFixed(4));
    const usedTokens = (agg._sum.promptTokens || 0) + (agg._sum.completionTokens || 0);
    const budgetUsd = org?.monthlyAiBudgetUsd ?? null;
    const tokenLimit = org?.monthlyAiTokenLimit ?? null;
    const overUsd = budgetUsd !== null && budgetUsd > 0 && spentUsd >= budgetUsd;
    const overTokens = tokenLimit !== null && tokenLimit > 0 && usedTokens >= tokenLimit;
    return {
      allowed: !overUsd && !overTokens,
      spentUsd,
      usedTokens,
      budgetUsd,
      tokenLimit,
    };
  }

  // ai_generated_code: Aggregate per-org monthly AI spend and usage breakdown by module and provider
  public static async getUsageSummary(orgId: string, days = 30) {
    const since = new Date(Date.now() - Math.max(1, days) * 24 * 60 * 60 * 1000);
    const [budget, byModule, byProvider, totalLogs] = await Promise.all([
      this.checkOrgBudget(orgId),
      prisma.aiUsageLog.groupBy({
        by: ['module'],
        where: { orgId, createdAt: { gte: since } },
        _sum: { promptTokens: true, completionTokens: true, estimatedCostUsd: true },
        _count: { id: true },
      }),
      prisma.aiUsageLog.groupBy({
        by: ['provider', 'model'],
        where: { orgId, createdAt: { gte: since } },
        _sum: { promptTokens: true, completionTokens: true, estimatedCostUsd: true },
        _count: { id: true },
      }),
      prisma.aiUsageLog.count({ where: { orgId, createdAt: { gte: since } } }),
    ]);

    return {
      days,
      totalCalls: totalLogs,
      monthlyBudget: budget,
      byModule: byModule.map((m) => ({
        module: m.module,
        calls: m._count.id,
        promptTokens: m._sum.promptTokens || 0,
        completionTokens: m._sum.completionTokens || 0,
        estimatedCostUsd: Number((m._sum.estimatedCostUsd || 0).toFixed(4)),
      })),
      byProvider: byProvider.map((p) => ({
        provider: p.provider,
        model: p.model,
        calls: p._count.id,
        promptTokens: p._sum.promptTokens || 0,
        completionTokens: p._sum.completionTokens || 0,
        estimatedCostUsd: Number((p._sum.estimatedCostUsd || 0).toFixed(4)),
      })),
    };
  }

  // ai_generated_code: Generate real dense semantic embeddings using configured OpenAI, Gemini, or OpenAI-compatible provider
  public static async generateEmbeddingVector(
    text: string,
    orgId?: string
  ): Promise<{ vector: number[]; model: string } | null> {
    const cleaned = text.trim().slice(0, 12000);
    if (!cleaned) return null;

    const resolved = await this.resolveConfig(orgId);
    if (!resolved.apiKey || resolved.provider === 'NONE') return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);

    try {
      if (resolved.provider === 'GEMINI') {
        const model = 'text-embedding-004';
        const url = `${this.GEMINI_BASE_URL}/${model}:embedContent?key=${encodeURIComponent(resolved.apiKey)}`;
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            content: { parts: [{ text: cleaned }] },
          }),
        });
        if (!resp.ok) return null;
        const data: any = await resp.json();
        const values = data?.embedding?.values;
        if (Array.isArray(values) && values.length > 0) {
          return { vector: values.map(Number), model };
        }
        return null;
      }

      if (resolved.provider === 'OPENAI' || (resolved.provider === 'OPENAI_COMPATIBLE' && resolved.baseUrl)) {
        const endpoint =
          resolved.provider === 'OPENAI'
            ? 'https://api.openai.com/v1/embeddings'
            : `${resolved.baseUrl!.replace(/\/$/, '')}/embeddings`;
        if (resolved.provider === 'OPENAI_COMPATIBLE') {
          await assertSafeExternalUrl(endpoint);
        }
        const model = 'text-embedding-3-small';
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${resolved.apiKey}`,
          },
          signal: controller.signal,
          body: JSON.stringify({ model, input: cleaned }),
        });
        if (!resp.ok) return null;
        const data: any = await resp.json();
        const values = data?.data?.[0]?.embedding;
        if (Array.isArray(values) && values.length > 0) {
          return { vector: values.map(Number), model };
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
