import { MCPClient } from "@mastra/mcp";

// zensuke に渡す MCP サーバー群。stdio で起動し、ツールは agent の `tools` に
// `...await mcp.listTools()` でマージする（sentry 系は zensuke.ts 側で allowlist 絞り込み）。
const servers: Record<string, any> = {
  // DuckDuckGo の web 検索。API キー不要・npx 一発で動く。
  duckduckgo: {
    command: "npx",
    args: ["-y", "duckduckgo-mcp"],
  },
};

// Sentry 公式 MCP。Bearer トークン認証（stdio）。SENTRY_ACCESS_TOKEN があるときだけ登録し、
// 未設定なら Sentry ツールは出ず、DuckDuckGo/weather はそのまま動く。
// トークンは Internal Integration（組織所有・非ユーザー）の read-only スコープ推奨
// （org:read / project:read / event:read）。本番(k8s)は larmia-k8s の Secret で注入する。
// SaaS(sentry.io) は host 指定不要。self-hosted のときだけ SENTRY_HOST を --host で渡す。
if (process.env.SENTRY_ACCESS_TOKEN) {
  servers.sentry = {
    command: "npx",
    args: [
      "-y",
      "@sentry/mcp-server@latest",
      ...(process.env.SENTRY_HOST ? [`--host=${process.env.SENTRY_HOST}`] : []),
      // Internal Integration トークンは org を列挙できないため、対象 org を固定する。
      // これにより find_projects / search_issues 等が org 指定なしで動く。
      ...(process.env.SENTRY_ORG_SLUG
        ? [`--organization-slug=${process.env.SENTRY_ORG_SLUG}`]
        : []),
    ],
    env: {
      SENTRY_ACCESS_TOKEN: process.env.SENTRY_ACCESS_TOKEN,
    },
  };
}

export const mcp = new MCPClient({ servers });
