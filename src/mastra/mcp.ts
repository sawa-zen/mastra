import { MCPClient } from "@mastra/mcp";

// DuckDuckGo の MCP サーバーを stdio で起動し、web 検索ツールを zensuke に提供する。
// API キー不要・npx 一発で動く（DuckDuckGo の HTML エンドポイントを使う）。
// ツールは agent の `tools` に `...await mcp.listTools()` でマージする。
export const mcp = new MCPClient({
  servers: {
    duckduckgo: {
      command: "npx",
      args: ["-y", "duckduckgo-mcp"],
    },
  },
});
