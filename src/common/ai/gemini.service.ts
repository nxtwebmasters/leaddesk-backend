import { AiProviderService } from './ai-provider.service';

// Backward-compatible facade delegating all AI calls to the multi-provider AiProviderService
export class GeminiService {
  public static resolveConfig(orgId?: string) {
    return AiProviderService.resolveConfig(orgId);
  }

  public static getOrgConfigStatus(orgId: string) {
    return AiProviderService.getOrgConfigStatus(orgId);
  }

  public static generateText(
    prompt: string,
    options: Parameters<typeof AiProviderService.generateText>[1] = {}
  ) {
    return AiProviderService.generateText(prompt, options);
  }

  public static generateJson<T>(
    prompt: string,
    options: Parameters<typeof AiProviderService.generateJson>[1] = {}
  ) {
    return AiProviderService.generateJson<T>(prompt, options);
  }
}
