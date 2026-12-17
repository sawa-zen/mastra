import { MCPClient } from "@mastra/mcp";

// zensuke に渡す MCP サーバー群。stdio で起動し、ツールは agent の `tools` に
// `...await mcp.listTools()` でマージする。
// 現在登録している MCP サーバーは無い。
// 旧 DuckDuckGo MCP (npx duckduckgo-mcp) は、パッケージが bun 前提でコンテナに
// bun が無く起動できないこと・DuckDuckGo HTML が bot チャレンジを返すようになった
// ことから廃止し、web 検索は tools/webSearch.ts の自作ツールに移行した。
const servers: Record<string, any> = {};

export const mcp =
  Object.keys(servers).length > 0 ? new MCPClient({ servers }) : null;
