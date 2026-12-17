import { Mastra } from "@mastra/core";
import { LibSQLStore } from "@mastra/libsql";
import { zensuke } from "./agents/zensuke";
import { OllamaGateway } from "./gateways/ollama";

const databaseUrl = process.env.DATABASE_URL ?? "file:./db.sqlite";

export const mastra = new Mastra({
  agents: { zensuke },
  // Studio のモデルピッカーに Ollama (ローカルモデル) を表示するためのカスタム gateway。
  gateways: {
    ollama: new OllamaGateway(),
  },
  storage: new LibSQLStore({ id: "zensuke-storage", url: databaseUrl }),
});
