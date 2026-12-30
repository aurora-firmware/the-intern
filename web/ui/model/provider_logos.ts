/** The logo file of each pi provider and the provider of a model (CR-006, Presentation decisions, Provider logos). */

/**
 * pi-ai 1.12.0's providers to the files of `web/ui/assets/providers/`. `radius`, `google-ai-ultra` and
 * `qwen-token-plan-individual-cn` have none here and show their initial.
 */
const LOGO_FILES: ReadonlyMap<string, string> = new Map([
    ["amazon-bedrock", "bedrock"],
    ["anthropic", "anthropic"],
    ["ant-ling", "ling"],
    ["azure", "azure"],
    ["baseten", "baseten"],
    ["cerebras", "cerebras"],
    ["cloudflare-ai-gateway", "cloudflare"],
    ["cloudflare-workers-ai", "cloudflare"],
    ["deepseek", "deepseek"],
    ["fireworks", "fireworks"],
    ["github-copilot", "githubcopilot"],
    ["google", "google"],
    ["google-vertex", "vertexai"],
    ["groq", "groq"],
    ["huggingface", "huggingface"],
    ["kimi-coding", "kimi"],
    ["meta", "meta"],
    ["minimax", "minimax"],
    ["minimax-cn", "minimax"],
    ["mistral", "mistral"],
    ["moonshotai", "moonshot"],
    ["moonshotai-cn", "moonshot"],
    ["nvidia", "nvidia"],
    ["openai", "openai"],
    ["openai-codex", "openai"],
    ["opencode", "opencode"],
    ["opencode-go", "opencode"],
    ["openrouter", "openrouter"],
    ["qwen-token-plan", "qwen"],
    ["qwen-token-plan-cn", "qwen"],
    ["qwen-token-plan-individual", "qwen"],
    ["together", "together"],
    ["typesafe", "typesafeai"],
    ["vercel-ai-gateway", "vercel"],
    ["xai", "xai"],
    ["xiaomi", "xiaomimimo"],
    ["xiaomi-token-plan-ams", "xiaomimimo"],
    ["xiaomi-token-plan-cn", "xiaomimimo"],
    ["xiaomi-token-plan-sgp", "xiaomimimo"],
    ["zai", "zai"],
    ["zai-coding-cn", "zai"],
]);

/** The address of `provider`'s logo relative to `/ui/`, or `undefined` for a provider the map doesn't name. */
export const providerLogo = (provider: string): string | undefined => {
    const file = LOGO_FILES.get(provider);
    return file === undefined ? undefined : `assets/providers/${file}.svg`;
};

/** The provider of a `provider/id` model name: the part before the first slash, as pi names it. */
export const providerOf = (model: string): string => model.split("/", 1)[0] as string;
