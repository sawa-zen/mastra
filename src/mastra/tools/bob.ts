import { createTool } from "@mastra/core/tools";
import { z } from "zod";

// Bob (3D モデリング / パストレーシングエンジン) のクラスタ内サービスを呼ぶツール。
// サービス: larmia-k8s の bob-deployment.yaml (namespace bob, node3, qemu-user-static 上で
// x86-64 バイナリを実行)。API: GET /spec, POST /eval {script, preview?}。
//
// コンテキスト節約のため、言語仕様 (bob spec, ~1000 tokens) は常時 system prompt に
// 載せず、3D モデリングを依頼されたときだけ bobSpecTool で取得する二段構え。
const BOB_URL = process.env.BOB_URL ?? "http://bob.bob.svc.cluster.local:8080";

export const bobSpecTool = createTool({
  id: "bob-spec",
  description:
    "3D モデリングツール Bob の言語仕様 (bob spec) を取得する。bob-eval がエラーになり書き方が分からないときだけ呼ぶ (通常は呼ばなくてよい)。",
  inputSchema: z.object({}),
  outputSchema: z.object({ spec: z.string() }),
  execute: async () => {
    const res = await fetch(`${BOB_URL}/spec`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      throw new Error(`bob /spec failed: ${res.status}`);
    }
    return { spec: await res.text() };
  },
});

export const bobEvalTool = createTool({
  id: "bob-eval",
  description:
    "Bob スクリプト (.pipe) を評価し、各部品の watertight / volume / bbox / faces / warnings を JSON で返す。エラー時は line と col 付きのメッセージを返す。",
  inputSchema: z.object({
    script: z.string().describe("Bob スクリプト (.pipe) の全文"),
  }),
  outputSchema: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    parts: z.any().optional(),
    warnings: z.any().optional(),
    note: z.string().optional(),
  }),
  execute: async ({ script }) => {
    const res = await fetch(`${BOB_URL}/eval`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ script, preview: false }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      return { ok: false, error: `bob /eval http ${res.status}` };
    }
    const data: any = await res.json();
    if (data?.result == null) {
      return {
        ok: false,
        error: "bob returned no JSON result",
        note: String(data?.stdout ?? data?.stderr ?? "").slice(0, 1000),
      };
    }
    return {
      ok: !!data.result.ok,
      error: data.result.error,
      // 部品ごとの全フィールド (bbox 等) を返すと 4B の 8192 コンテキストを
      // 圧迫するため、判定に必要な最小限だけに絞って返す。
      parts: data.result.parts
        ? Object.fromEntries(
            Object.entries(data.result.parts).map(([name, p]: [string, any]) => [
              name,
              {
                watertight: p?.watertight,
                faces: p?.faces,
                volume: p?.volume,
                ...(p?.error ? { error: p.error } : {}),
              },
            ]),
          )
        : undefined,
      warnings: data.result.warnings,
    };
  },
});
