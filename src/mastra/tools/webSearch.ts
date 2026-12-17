import { createTool } from "@mastra/core/tools";
import { z } from "zod";

// web 検索ツール。検索 API キー不要で web 検索する。
//
// 経緯:
// - 旧実装: DuckDuckGo MCP (npx duckduckgo-mcp) → パッケージが bun 前提でコンテナに
//   bun が無く起動できない。さらに DuckDuckGo HTML が bot チャレンジ (HTTP 202) を返す
// - 直接 scrape: Bing HTML を fetch する実装も試したが、クラスタの IP に対して Bing が
//   無関係な結果 (poisoned results) を返すことがあり不安定 (Raspberry Pi 5 発売日 で
//   Kahoot! やスクレイピング対策のページが返る)
// - 現実装: r.jina.ai の無料リーダープロキシ経由で DuckDuckGo/Bing の結果を
//   Markdown として取得する。キー不要・Jina 側 IP から取得されるため poisoning を
//   回避でき、結果もパースしやすい。0 件なら Bing にフォールバック
const JINA_READER = "https://r.jina.ai/";
const MAX_RESULTS = 5;

function cleanMarkdown(s: string): string {
  return s
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\\/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// DuckDuckGo のリダイレクト (duckduckgo.com/l/?uddg=<url-encoded>) を実 URL に戻す。
function unwrapDdgUrl(href: string): string {
  try {
    const u = new URL(href);
    if (u.hostname.endsWith("duckduckgo.com")) {
      const uddg = u.searchParams.get("uddg");
      if (uddg) return uddg;
    }
  } catch {
    // 解釈できなければそのまま
  }
  return href;
}

// Bing のリダイレクト (bing.com/ck/a?...&u=a1<base64url>) を実 URL に戻す。
function unwrapBingUrl(href: string): string {
  try {
    const u = new URL(href.replace(/&amp;/g, "&"));
    if (u.hostname.endsWith("bing.com")) {
      const enc = u.searchParams.get("u");
      if (enc && enc.startsWith("a1")) {
        const b64 = enc.slice(2).replace(/-/g, "+").replace(/_/g, "/");
        const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
        return Buffer.from(padded, "base64").toString("utf8");
      }
    }
  } catch {
    // 解釈できなければそのまま
  }
  return href;
}

type SearchResult = { title: string; url: string; snippet: string };

// DuckDuckGo HTML を Markdown 化した出力をパースする。
//   ## [title](url)
//   [![Image](...)](...) / [snippet text](...)
function parseDdgMarkdown(md: string): SearchResult[] {
  const results: SearchResult[] = [];
  const headingRe = /^## \[(.+?)\]\((.+?)\)\s*$/gm;
  const heads = [...md.matchAll(headingRe)];
  for (let i = 0; i < heads.length && results.length < MAX_RESULTS; i++) {
    const m = heads[i];
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < heads.length ? (heads[i + 1].index ?? md.length) : md.length;
    const body = md.slice(start, end);
    let snippet = "";
    for (const line of body.split("\n")) {
      const lm = line.match(/^\[(.+)\]\((?:https?:)?\/\/.+\)\s*$/);
      if (!lm) continue;
      if (lm[1].startsWith("![")) continue; // 画像リンクを除く
      const text = cleanMarkdown(lm[1]);
      if (text.length > snippet.length) snippet = text;
    }
    const title = cleanMarkdown(m[1]);
    const url = unwrapDdgUrl(m[2]);
    if (title) results.push({ title, url, snippet });
  }
  return results;
}

// Bing 検索結果を Markdown 化した出力をパースする。
//   1.   ## [title](url)
//   snippet text
function parseBingMarkdown(md: string): SearchResult[] {
  const results: SearchResult[] = [];
  const headingRe = /^\d+\.\s+## \[(.+?)\]\((.+?)\)\s*$/gm;
  const heads = [...md.matchAll(headingRe)];
  for (let i = 0; i < heads.length && results.length < MAX_RESULTS; i++) {
    const m = heads[i];
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < heads.length ? (heads[i + 1].index ?? md.length) : md.length;
    const body = md.slice(start, end);
    let snippet = "";
    for (const line of body.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      if (/^\d+\./.test(t) || t.startsWith("#") || t.startsWith("[")) continue;
      snippet = cleanMarkdown(t);
      break;
    }
    const title = cleanMarkdown(m[1]);
    const url = unwrapBingUrl(m[2]);
    if (title) results.push({ title, url, snippet });
  }
  return results;
}

async function fetchMarkdown(targetUrl: string): Promise<string> {
  const res = await fetch(`${JINA_READER}${targetUrl}`, {
    headers: { Accept: "text/plain" },
  });
  if (!res.ok) {
    throw new Error(`search proxy failed: ${res.status} ${res.statusText}`);
  }
  return res.text();
}

async function searchWithRetry(
  parse: (md: string) => SearchResult[],
  targetUrl: string,
): Promise<SearchResult[]> {
  // r.jina.ai はたまに空に近い応答を返すことがあるため、0 件なら少し待って 1 回だけ再試行。
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const results = parse(await fetchMarkdown(targetUrl));
      if (results.length > 0) return results;
    } catch (e) {
      if (attempt === 1) throw e;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return [];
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
    const q = encodeURIComponent(query);

    // 1) DuckDuckGo (r.jina.ai リーダー経由)
    let results = await searchWithRetry(
      parseDdgMarkdown,
      `https://html.duckduckgo.com/html/?q=${q}`,
    );

    // 2) 0 件なら Bing (r.jina.ai リーダー経由) にフォールバック
    if (results.length === 0) {
      results = await searchWithRetry(
        parseBingMarkdown,
        `https://www.bing.com/search?q=${q}&setlang=ja&mkt=ja-JP`,
      );
    }

    return { query, results };
  },
});
