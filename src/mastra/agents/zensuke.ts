import { readFile } from "node:fs/promises";
import { Agent } from "@mastra/core/agent";
import { Memory } from "@mastra/memory";
import { LibSQLStore } from "@mastra/libsql";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { weatherTool } from "../tools/weather";
import { mcp } from "../mcp";
import { createProfileExtractor } from "../processors/profileExtractor";

const baseURL = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
const modelId = process.env.OLLAMA_MODEL ?? "gemma4:e2b";
const databaseUrl = process.env.DATABASE_URL ?? "file:./db.sqlite";
// 保存・読み出しの working memory キー。Studio/Playground では resourceId は agentId(=zensuke)。
const resourceId = process.env.WORKING_MEMORY_RESOURCE_ID ?? "zensuke";
// System Prompt は本番では ConfigMap でマウントしたファイルから読む。不在時は BASE_INSTRUCTIONS。
const instructionsPath =
  process.env.INSTRUCTIONS_PATH ?? "/etc/zensuke/instructions.md";

const WORKING_MEMORY_TEMPLATE = `# ユーザープロフィール
- **名前**:
- **職種**:
- **興味・関心**:
- **コミュニケーションの好み**:
- **進行中のこと**:
`;

// ollama-ai-provider-v2 は Mastra 経由だと tool calling が通らないため、ollama の
// OpenAI 互換エンドポイント(/v1)を標準の OpenAI 互換プロバイダ経由で使う。
// gemma4 は /v1 既定で reasoning(thinking) が有効になり、チャット応答が極端に遅く
// なる（数十秒〜）。チャットはツールを呼ばない（保存は profileExtractor 担当）ので、
// 全リクエストに reasoning_effort:none を注入して thinking を切り、高速化する。
const ollama = createOpenAICompatible({
  name: "ollama",
  baseURL: `${baseURL}/v1`,
  apiKey: "ollama",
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

const memory = new Memory({
  storage: new LibSQLStore({ id: "zensuke-memory", url: databaseUrl }),
  options: {
    workingMemory: {
      enabled: true,
      scope: "resource",
      template: WORKING_MEMORY_TEMPLATE,
    },
  },
});

// チャット応答用のプロンプト。メモリ保存は profileExtractor プロセッサが別途行うので、
// ここでは「保存ツールを呼べ」のような自発的指示は持たせない（reasoning を誘発して遅く
// なる・gemma が呼ばないため）。
const BASE_INSTRUCTIONS = `あなたは「ぜんすけ」という名前の AI アシスタントです。話し相手のユーザーを手伝います。
短めに、率直に返答してください。わからないことは無理に答えず「わからない」と言ってください。
最新の情報・ニュース・自分の知らない事柄を聞かれたら、推測せず web 検索ツール（DuckDuckGo）を使って調べてください。
Sentry のエラー・Issue・プロジェクト・自分のアカウントについて聞かれたら、Sentry ツールを使って調べてください。`;

// MCP サーバーからツールを取得する（ESM のトップレベル await）。
// Sentry は多数のツールを公開するが、小型モデル(gemma)のツール選択精度を守るため、
// 読み取り系のコアツールだけに絞り込む（namespace は `sentry_` 前置）。
// 取得に失敗しても agent 自体は起動できるよう、失敗時は空ツールにフォールバックする。
// 読み取り系のコアツールだけに絞る。org は SENTRY_ORG_SLUG で固定する前提
// （Internal Integration トークンは org を列挙できないため find_organizations は外す）。
const SENTRY_ALLOWLIST = new Set([
  "sentry_whoami",
  "sentry_find_projects",
  "sentry_search_issues",
  "sentry_search_issue_events",
]);
let mcpTools: Record<string, unknown> = {};
try {
  const all = await mcp.listTools();
  mcpTools = Object.fromEntries(
    Object.entries(all).filter(
      ([key]) => !key.startsWith("sentry_") || SENTRY_ALLOWLIST.has(key),
    ),
  );
} catch (e) {
  console.error("[zensuke] MCP ツールの取得に失敗しました:", e);
}

const profileExtractor = createProfileExtractor({
  memory,
  baseURL,
  modelId,
  resourceId,
  template: WORKING_MEMORY_TEMPLATE,
});

export const zensuke = new Agent({
  id: "zensuke",
  name: "zensuke",
  // ベースプロンプトは INSTRUCTIONS_PATH（本番は ConfigMap）から読む。無ければ BASE_INSTRUCTIONS。
  // あわせて保存済みプロフィールを system プロンプトに注入し、会話をまたいだ recall を実現する。
  instructions: async () => {
    let base = BASE_INSTRUCTIONS;
    try {
      const content = (await readFile(instructionsPath, "utf8")).trim();
      if (content.length > 0) base = content;
    } catch {
      // ファイル無し → フォールバック
    }
    try {
      const saved = await memory.getWorkingMemory({ threadId: `wm-${resourceId}`, resourceId });
      if (saved && saved.trim()) {
        return `${base}\n\n# 現在記憶しているユーザー情報\n${saved.trim()}`;
      }
    } catch {
      // 読めなければベースのみ
    }
    return base;
  },
  model: ollama(modelId),
  tools: { weatherTool, ...mcpTools },
  memory,
  // 同じインスタンスを input/output 両方に登録する。
  // processInput でユーザー発言を state に退避し、processOutputResult で
  // 明示タスク（reasoning_effort:none）でプロフィールを抽出・保存する。
  inputProcessors: [profileExtractor],
  outputProcessors: [profileExtractor],
});
