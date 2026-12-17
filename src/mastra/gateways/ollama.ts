import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { MastraModelGateway, type ProviderConfig } from "@mastra/core/llm";

export const OLLAMA_GATEWAY_ID = "ollama";

const baseURL = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
const modelId = process.env.OLLAMA_MODEL ?? "gemma4:e2b";

// ollama-ai-provider-v2 は Mastra 経由だと tool calling が通らないため、ollama の
// OpenAI 互換エンドポイント(/v1)を標準の OpenAI 互換プロバイダ経由で使う。
// Ollama の /v1 は既定で reasoning(thinking) が有効になり、Qwen3.5 だとチャット応答が
// 極端に遅くなるので、全リクエストに reasoning_effort: "none" を注入して thinking を切る。
function createOllamaProvider(apiKey: string) {
  return createOpenAICompatible({
    name: OLLAMA_GATEWAY_ID,
    baseURL: `${baseURL}/v1`,
    apiKey: apiKey || "ollama",
    fetch: async (url: any, options: any) => {
      if (options?.body && typeof options.body === "string") {
        try {
          const body = JSON.parse(options.body);
          body.reasoning_effort = "none";
          options = { ...options, body: JSON.stringify(body) };
        } catch {
          // JSON でなければそのまま
        }
      }
      return fetch(url, options);
    },
  });
}

// Studio のモデルピッカーに Ollama を表示するためのカスタム gateway。
// createOpenAICompatible の model インスタンスを Agent に直接渡すだけだと
// Mastra の model registry に載らず、Studio でモデルを選択できない。
// providerId を gateway id と同一 ("ollama") にすると、provider 一覧の id が
// "ollama" 単体になり、モデル router ID も "ollama/<model>" の 2 パーツ形式になる。
// (providerId を変えると id が "gateway/provider" になり、Studio の agent.provider
//  (= gateway id) との突き合わせが外れてモデルピッカーが空になる)
export class OllamaGateway extends MastraModelGateway {
  readonly id = OLLAMA_GATEWAY_ID;
  readonly name = "Ollama (local)";

  async fetchProviders(): Promise<Record<string, ProviderConfig>> {
    return {
      [this.id]: {
        name: "Ollama",
        models: [modelId],
        // connected 判定はこの環境変数が設定されているかで行われる
        // (mastra-server-deployment.yaml で OLLAMA_API_KEY=ollama を設定)
        apiKeyEnvVar: "OLLAMA_API_KEY",
        gateway: this.id,
        url: `${baseURL}/v1`,
        docUrl: "https://ollama.com",
      },
    };
  }

  buildUrl(): string {
    return `${baseURL}/v1`;
  }

  async getApiKey(): Promise<string> {
    return process.env.OLLAMA_API_KEY ?? "ollama";
  }

  resolveLanguageModel(
    args: Parameters<MastraModelGateway["resolveLanguageModel"]>[0],
  ) {
    return createOllamaProvider(args.apiKey).chatModel(args.modelId);
  }
}

export const ollamaModelRouterId = `${OLLAMA_GATEWAY_ID}/${modelId}`;
