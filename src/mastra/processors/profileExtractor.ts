import type { Memory } from "@mastra/memory";

/**
 * gemma4:e2b は「ユーザーが事実を述べたら自発的に updateWorkingMemory を呼ぶ」という
 * 自発的ツール呼び出しが苦手（reasoning を有効にしないと呼ばず、有効にすると激遅）。
 * 一方「天気を取得して」のような明示タスクは reasoning 無しでも確実にこなせる。
 *
 * そこでチャット応答とは別に、毎ターン後にこのプロセッサが「ユーザー発言から
 * プロフィールを抽出して更新版 markdown を出力せよ」という明示タスクを 1 回投げ
 * （reasoning_effort: none で高速）、結果を working memory に保存する。
 * チャット側の自発性に依存しないので確実かつ速い。
 */
export function createProfileExtractor(opts: {
  memory: Memory;
  baseURL: string;
  modelId: string;
  resourceId: string;
  template: string;
}) {
  const { memory, baseURL, modelId, resourceId, template } = opts;

  return {
    id: "profile-extractor",
    // 生成前にユーザー発言を state へ退避（processOutputResult の messages には
    // アシスタント出力しか入らないため）。
    processInput(args: any) {
      try {
        const messages: any[] = Array.isArray(args?.messages) ? args.messages : [];
        // Mastra 1.89+ ではユーザー入力メッセージの role が "signal" になる
        // (旧: "user")。どちらも受け付ける。
        const lastUser = [...messages]
          .reverse()
          .find((m) => m?.role === "user" || m?.role === "signal");
        const text = extractText(lastUser);
        // 自己情報を含みそうな発言のときだけ抽出対象にする。
        // 挨拶・質問・お礼などでは抽出を走らせず、node5 への余計な負荷を避ける
        // （毎ターン抽出すると単一 Pi の ollama でチャットと競合して遅くなる）。
        if (text && looksLikeSelfInfo(text) && args?.state) args.state.userText = text;
      } catch {
        // 失敗してもチャットは続行
      }
      return args.messages;
    },
    processOutputResult(args: any) {
      const userText: string = args?.state?.userText ?? "";
      // 抽出・保存は await しない（fire-and-forget）。チャット応答の速度を
      // 落とさないため。mastra-server は常駐プロセスなので裏で完了する。
      if (userText) {
        void extractAndSave({ memory, baseURL, modelId, resourceId, template }, userText);
      }
      return args.messages;
    },
  };
}

// ユーザーが「自分について」述べていそうかの簡易判定。挨拶・質問・お礼などは
// 抽出をスキップして node5 への負荷とチャットとの競合を避ける。
function looksLikeSelfInfo(text: string): boolean {
  return /(私|僕|俺|自分|わたし|ぼく|おれ|名前|呼ん|好き|嫌い|苦手|得意|興味|趣味|関心|仕事|職|専門|エンジニア|デザイナー|住ん|出身|やってる|触って|作って|使って|勉強|担当)/.test(
    text,
  );
}

// 同一 resource で抽出が同時多重に走らないようにする（ollama 競合の緩和）。
const inFlight = new Set<string>();

async function extractAndSave(
  opts: { memory: Memory; baseURL: string; modelId: string; resourceId: string; template: string },
  userText: string,
): Promise<void> {
  const { memory, baseURL, modelId, resourceId, template } = opts;
  if (inFlight.has(resourceId)) return;
  inFlight.add(resourceId);
  try {
    const current =
      (await memory.getWorkingMemory({ threadId: `wm-${resourceId}`, resourceId })) || template;

    const system = `あなたはユーザープロフィールの抽出・更新器です。「現在のプロフィール」とユーザーの発言を読み、更新後のプロフィール markdown を出力してください。
- ユーザーが自分について述べた事実（名前・職種・興味関心・コミュニケーションの好み・進行中のこと）があれば該当項目を更新する。
- 新しい情報が無ければ現在のプロフィールをそのまま出力する。
- 「ぜんすけ」は AI 自身の名前なので、ユーザーの名前として記録しない。
- テンプレートの形式を厳守し、markdown 以外（説明・前置き）は一切出力しない。

現在のプロフィール:
${current}`;

    const res = await fetch(`${baseURL}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: "Bearer ollama", "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelId,
        reasoning_effort: "none",
        messages: [
          { role: "system", content: system },
          { role: "user", content: userText },
        ],
      }),
    });
    if (!res.ok) return;
    const data: any = await res.json();
    const out: string = data?.choices?.[0]?.message?.content ?? "";

    const profile = extractProfileBlock(out);
    if (profile && hasAnyValue(profile)) {
      await memory.updateWorkingMemory({
        threadId: `wm-${resourceId}`,
        resourceId,
        workingMemory: profile,
      });
    }
  } catch {
    // 抽出/保存に失敗してもチャットには影響させない
  } finally {
    inFlight.delete(resourceId);
  }
}

function extractText(message: any): string {
  const c = message?.content;
  if (typeof c === "string") return c;
  if (c && typeof c === "object") {
    if (typeof c.content === "string") return c.content;
    if (Array.isArray(c.parts)) {
      return c.parts
        .filter((p: any) => p?.type === "text" && typeof p.text === "string")
        .map((p: any) => p.text)
        .join("");
    }
  }
  return "";
}

// 出力から「# ユーザープロフィール」ブロックを取り出す（前後の余計な文を除去）
function extractProfileBlock(text: string): string | null {
  const idx = text.indexOf("# ユーザープロフィール");
  if (idx === -1) return null;
  return text.slice(idx).trim();
}

// 少なくとも 1 項目に値が入っているか（空テンプレの上書きを防ぐ）
function hasAnyValue(profile: string): boolean {
  return profile
    .split("\n")
    .filter((l) => l.startsWith("-"))
    .some((l) => {
      const v = l.split(":").slice(1).join(":").trim();
      return v.length > 0;
    });
}
