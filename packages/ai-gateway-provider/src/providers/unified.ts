import type { OpenAICompatibleProviderSettings } from "@ai-sdk/openai-compatible";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

function usesCompletionTokenLimit(model: unknown): boolean {
	if (typeof model !== "string" || !model.startsWith("openai/")) {
		return false;
	}
	const modelId = model.slice("openai/".length);
	// Match the reasoning model families used by the native OpenAI SDK, not
	// other providers or arbitrary model aliases on the unified endpoint.
	return (
		/^(?:o1|o3|o4-mini)(?:-|$)/.test(modelId) ||
		(/^gpt-5(?:[.-]|$)/.test(modelId) && !modelId.startsWith("gpt-5-chat"))
	);
}

/**
 * @deprecated Call the model by its AI Gateway catalog id with `createAI`
 * from `agents/models/ai-sdk`: `ai("anthropic/claude-opus-4.8")`.
 */
export const createUnified = (arg?: Partial<OpenAICompatibleProviderSettings>) => {
	return createOpenAICompatible({
		baseURL: "https://gateway.ai.cloudflare.com/v1/compat", // intercepted and replaced with actual base URL later
		name: "Unified",
		...(arg || {}),
		transformRequestBody: (body) => {
			const transformed = arg?.transformRequestBody?.(body) ?? body;
			if (!usesCompletionTokenLimit(transformed.model) || transformed.max_tokens == null) {
				return transformed;
			}
			const { max_tokens, ...rest } = transformed;
			return {
				...rest,
				max_completion_tokens: rest.max_completion_tokens ?? max_tokens,
			};
		},
	});
};

/**
 * @deprecated Call the model by its AI Gateway catalog id with `createAI`
 * from `agents/models/ai-sdk`: `ai("anthropic/claude-opus-4.8")`.
 */
export const unified = createUnified();
