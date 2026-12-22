import { readFile } from "node:fs/promises";
import { Agent } from "@mastra/core/agent";
import { Memory } from "@mastra/memory";
import { LibSQLStore } from "@mastra/libsql";
import { weatherTool } from "../tools/weather";
import { webSearchTool } from "../tools/webSearch";
import { bobSpecTool, bobEvalTool } from "../tools/bob";
import { mcp } from "../mcp";
import { createProfileExtractor } from "../processors/profileExtractor";
import { ollamaModelRouterId } from "../gateways/ollama";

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

const memory = new Memory({
  storage: new LibSQLStore({ id: "zensuke-memory", url: databaseUrl }),
  options: {
    // 会話履歴: 既定は件数 10 のみ (5 往復)。件数上限を 30 に緩めつつ、
    // トークン予算 (system + history + current turn) 5500 を超えたら古い順に
    // トリムする。Ollama の num_ctx=8192 に対して生成分 ~2700 トークンの余白を
    // 残す設定。長文でも溢れず、短い会話なら 5 往復より長く文脈を保持できる。
    lastMessages: 30,
    messageHistory: { maxTokens: 5500 },
    workingMemory: {
      enabled: true,
      scope: "resource",
      template: WORKING_MEMORY_TEMPLATE,
      // 組み込みの working memory 更新ツール (updateWorkingMemory) と長い指示
      // (~1300 文字) を無効化し、読み取り専用の短い指示だけにする。
      // プロフィール更新は profileExtractor (コード側) が updateWorkingMemory API
      // を直接呼んで行う。Pi ではプロンプト prefill が 10 tok/s しか出ないため、
      // 約 600 トークンの削減がチャットの体感遅延 (prefill ~2 分) に直結する。
      agentManaged: false,
    },
  },
});

// チャット応答用のプロンプト。メモリ保存は profileExtractor プロセッサが別途行うので、
// ここでは「保存ツールを呼べ」のような自発的指示は持たせない（reasoning を誘発して遅く
// なる・gemma が呼ばないため）。
const BASE_INSTRUCTIONS = `あなたは「ぜんすけ」という名前の AI アシスタントです。話し相手のユーザーを手伝います。
短めに、率直に返答してください。わからないことは無理に答えず「わからない」と言ってください。
最新の情報・ニュース・自分の知らない事柄を聞かれたら、推測せず web 検索ツールを使って調べてください。`;

// MCP サーバーからツールを取得する（ESM のトップレベル await）。
// 取得に失敗しても agent 自体は起動できるよう、失敗時は空ツールにフォールバックする。
let mcpTools: Record<string, unknown> = {};
if (mcp) {
  try {
    mcpTools = await mcp.listTools();
  } catch (e) {
    console.error("[zensuke] MCP ツールの取得に失敗しました:", e);
  }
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
  // 保存済みプロフィール (working memory) は Mastra のメモリ機構が読み取り専用指示
  // (agentManaged: false) として system に注入するので、ここでは追加しない。
  instructions: async () => {
    let base = BASE_INSTRUCTIONS;
    try {
      const content = (await readFile(instructionsPath, "utf8")).trim();
      if (content.length > 0) base = content;
    } catch {
      // ファイル無し → フォールバック
    }
    return base;
  },
  model: ollamaModelRouterId,
  tools: { weatherTool, webSearchTool, bobSpecTool, bobEvalTool, ...mcpTools },
  memory,
  // 同じインスタンスを input/output 両方に登録する。
  // processInput でユーザー発言を state に退避し、processOutputResult で
  // 明示タスク（reasoning_effort:none）でプロフィールを抽出・保存する。
  inputProcessors: [profileExtractor],
  outputProcessors: [profileExtractor],
});
