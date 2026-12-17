import { createTool } from "@mastra/core/tools";
import { z } from "zod";

// web 検索ツール。外部の検索 API キーや MCP を使わず、Bing の HTML 検索結果を
// fetch して上位のタイトル/URL/スニペットを返す。
// 旧実装は DuckDuckGo MCP (npx duckduckgo-mcp) だったが、(1) パッケージが bun 前提で
// コンテナに bun が無く起動できない、(2) DuckDuckGo の HTML エンドポイントは bot
// チャレンジ (HTTP 202 anomaly) を返すようになった、の二重で使えなくなったため置換。
const SEARCH_URL = "https://www.bing.com/search";
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const MAX_RESULTS = 5;

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) =>
      String.fromCodePoint(parseInt(h, 16)),
    )
    .replace(/&#(\d+);/g, (_, d: string) =>
      String.fromCodePoint(Number(d)),
    )
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

// Bing の結果リンクは https://www.bing.com/ck/a?...&u=a1<base64url> のリダイレクト。
// u パラメータをデコードして実 URL を取り出す (直接 URL ならそのまま返す)。
function resolveBingUrl(href: string): string {
  const decoded = decodeEntities(href);
  try {
    const url = new URL(decoded);
    if (url.hostname.endsWith("bing.com")) {
      const u = url.searchParams.get("u");
      if (u && u.startsWith("a1")) {
        const b64 = u.slice(2).replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        return Buffer.from(padded, "base64").toString("utf8");
      }
    }
  } catch {
    // URL として解釈できなければそのまま
  }
  return decoded;
}

export const webSearchTool = createTool({
  id: "web-search",
  description:
    "Web を検索して上位の検索結果 (タイトル・URL・スニペット) を取得する。最新の情報・ニュース・自分の知らない事柄を調べるときに使う。",
  inputSchema: z.object({
    query: z.string().describe("検索クエリ。日本語/英語どちらでも可"),
  }),
  outputSchema: z.object({
    query: z.string(),
    results: z.array(
      z.object({
        title: z.string(),
        url: z.string(),
        snippet: z.string(),
      }),
    ),
  }),
  execute: async ({ query }) => {
    const url = new URL(SEARCH_URL);
    url.searchParams.set("q", query);
    url.searchParams.set("setlang", "ja");

    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "ja,en;q=0.8",
      },
    });
    if (!res.ok) {
      throw new Error(`web search failed: ${res.status} ${res.statusText}`);
    }
    const html = await res.text();

    const results: Array<{ title: string; url: string; snippet: string }> = [];
    for (const block of html.split('<li class="b_algo"').slice(1)) {
      const h2 = block.match(
        /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/,
      );
      if (!h2) continue;
      const p = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
      results.push({
        title: stripTags(h2[2]),
        url: resolveBingUrl(h2[1]),
        snippet: p ? stripTags(p[1]) : "",
      });
      if (results.length >= MAX_RESULTS) break;
    }

    return { query, results };
  },
});
