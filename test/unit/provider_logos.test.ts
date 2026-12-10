/** The provider logo map and the provider of a model (CR-006, Presentation decisions, Provider logos). */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { providerLogo, providerOf } from "../../web/ui/model/provider_logos.ts";

const UI_DIR = new URL("../../web/ui/", import.meta.url);

const MAPPED_PROVIDERS = [
    "amazon-bedrock",
    "anthropic",
    "ant-ling",
    "azure",
    "baseten",
    "cerebras",
    "cloudflare-ai-gateway",
    "cloudflare-workers-ai",
    "deepseek",
    "fireworks",
    "github-copilot",
    "google",
    "google-vertex",
    "groq",
    "huggingface",
    "kimi-coding",
    "meta",
    "minimax",
    "minimax-cn",
    "mistral",
    "moonshotai",
    "moonshotai-cn",
    "nvidia",
    "openai",
    "openai-codex",
    "opencode",
    "opencode-go",
    "openrouter",
    "qwen-token-plan",
    "qwen-token-plan-cn",
    "qwen-token-plan-individual",
    "together",
    "typesafe",
    "vercel-ai-gateway",
    "xai",
    "xiaomi",
    "xiaomi-token-plan-ams",
    "xiaomi-token-plan-cn",
    "xiaomi-token-plan-sgp",
    "zai",
    "zai-coding-cn",
];

describe("providerLogo", () => {
    for (const provider of MAPPED_PROVIDERS) {
        it(`gives the address of an existing file for ${provider} ac_1`, () => {
            const address = providerLogo(provider);
            assert.match(address ?? "", /^assets\/providers\/[a-z]+\.svg$/);
            assert.ok(existsSync(new URL(address as string, UI_DIR)), `${address} is missing`);
        });
    }

    it("gives the shared file to providers that share a logo ac_1", () => {
        assert.equal(providerLogo("openai-codex"), "assets/providers/openai.svg");
        assert.equal(providerLogo("github-copilot"), "assets/providers/githubcopilot.svg");
    });

    it("gives undefined for radius, which has no logo ac_2", () => {
        assert.equal(providerLogo("radius"), undefined);
    });

    it("gives undefined for a provider a later pi release adds ac_2", () => {
        assert.equal(providerLogo("some-new-provider"), undefined);
    });

    it("gives undefined for a name on the object prototype ac_2", () => {
        assert.equal(providerLogo("constructor"), undefined);
    });
});

describe("providerOf", () => {
    it("gives the part before the first slash ac_3", () => {
        assert.equal(providerOf("openrouter/anthropic/claude-sonnet"), "openrouter");
    });

    it("gives the provider of a model with one slash ac_3", () => {
        assert.equal(providerOf("anthropic/claude-opus"), "anthropic");
    });
});

describe("the logo folder", () => {
    it("ships the MIT licence of Lobe Icons beside the logos ac_4", () => {
        const text = readFileSync(new URL("assets/providers/LICENSE.txt", UI_DIR), "utf8");
        assert.match(text, /MIT License/);
        assert.match(text, /Copyright \(c\) 2023 LobeHub/);
    });
});
