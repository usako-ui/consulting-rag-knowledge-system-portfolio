import { GEMINI_CONFIG } from '@/config/geminiConfig'
import { knowledgeBase } from '@/data/knowledgeBase'
import {
  GEMINI_FAILURE_MESSAGES,
  GeminiCallError,
  GeminiHttpError,
  callGeminiWithFallback,
  classifyGeminiError,
  fetchAvailableModels,
  fetchGenerateContent,
  type GeminiFailureKind,
} from '@/lib/gemini-model'

const { apiBase, embeddingModel, rag } = GEMINI_CONFIG

// モデルが切り替わっても答えの形が崩れないよう、JSON の形を API 側で縛る。
// 別名（-latest）は予告なく新しいモデルへ切り替わるため（模擬案件の決定 2026-12-14）
const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    answerable: { type: 'BOOLEAN' },
    answer: { type: 'STRING' },
    usedSourceIds: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['answerable', 'answer', 'usedSourceIds'],
} as const

/**
 * このキーで一覧に載っているモデル（画面を開いている間だけ覚える）。
 * 一覧の取得は1往復増えるため、同じキーでは1回だけにする。
 * キーはメモリにだけ置き、保存・送信はしない（再読み込みで消える）。
 */
let availableModelsCache: { apiKey: string; models: Promise<Set<string> | null> } | null = null

function getAvailableModels(apiKey: string): Promise<Set<string> | null> {
  if (availableModelsCache?.apiKey !== apiKey) {
    const models = fetchAvailableModels(apiKey).then(result => {
      // 取れなかった時は覚えない（一時的な失敗のことがあるため、次の質問で取り直す）
      if (result === null && availableModelsCache?.models === models) availableModelsCache = null
      return result
    })
    availableModelsCache = { apiKey, models }
  }
  return availableModelsCache.models
}

/** 「クリア」の時に呼ぶ。覚えていたキーと一覧をメモリから消す */
export function clearAvailableModelsCache(): void {
  availableModelsCache = null
}

/**
 * 共通部品の失敗の種類を、画面側が使う GeminiError の code に合わせる。
 * 混雑・時間切れ・送り方・読み取れない応答は、既存の code に当てはまるものがないため 'unknown' にまとめる
 * （画面は code ではなく案内文を出すため。code で分ける時は種類を足す）
 */
const FAILURE_CODE: Record<GeminiFailureKind, GeminiError['code']> = {
  invalid_key: 'auth',
  quota: 'quota',
  model_unavailable: 'model',
  network: 'cors',
  busy: 'unknown',
  timeout: 'unknown',
  bad_request: 'unknown',
  bad_response: 'unknown',
}

export type RagResult = {
  answerable: boolean
  main: string
  sources: { title: string; page: string }[]
}

export class GeminiError extends Error {
  constructor(
    public readonly code: 'auth' | 'quota' | 'model' | 'cors' | 'unknown',
    message: string,
  ) {
    super(message)
    this.name = 'GeminiError'
  }
}

/**
 * 埋め込みの失敗を、回答と同じ共通部品の案内文（原因が分かる日本語）にそろえる。
 * 状態コードや Google の返した原文は画面に出さない（見る人には分かりにくく、URL などが混ざることがあるため）
 */
function buildGeminiError(status: number, body: unknown): GeminiError {
  const error = (body as { error?: { status?: string; details?: { reason?: string }[] } })?.error
  const reason = [error?.status ?? '', ...(error?.details ?? []).map(d => d.reason ?? '')].join(' ')
  // 埋め込みは1回だけ呼ぶため、403 はモデルではなくキーの権限の問題と見る（部品で全部 403 の時と同じ扱い）
  const kind: GeminiFailureKind =
    status === 403 ? 'invalid_key' : classifyGeminiError(new GeminiHttpError(status, reason), false)
  return new GeminiError(FAILURE_CODE[kind], GEMINI_FAILURE_MESSAGES[kind])
}

async function embedText(
  text: string,
  apiKey: string,
  taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY',
): Promise<number[]> {
  const url = `${apiBase}/${embeddingModel}:embedContent`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      model: `models/${embeddingModel}`,
      content: { parts: [{ text }] },
      taskType,
    }),
  }).catch(() => {
    throw new GeminiError('cors', GEMINI_FAILURE_MESSAGES.network)
  })

  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw buildGeminiError(res.status, body)
  }

  const data = await res.json() as { embedding?: { values?: number[] } }
  const values = data?.embedding?.values
  if (!values?.length) throw new GeminiError('unknown', GEMINI_FAILURE_MESSAGES.bad_response)
  return values
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb)
  return denom === 0 ? 0 : dot / denom
}

// 架空文書7件を順番に埋め込む（初回のみ呼び出し、結果をコンポーネント側でキャッシュ）
export async function embedChunks(apiKey: string): Promise<number[][]> {
  const embeddings: number[][] = []
  for (const chunk of knowledgeBase) {
    const vec = await embedText(chunk.title + '\n' + chunk.content, apiKey, 'RETRIEVAL_DOCUMENT')
    embeddings.push(vec)
  }
  return embeddings
}

export async function ragSearch(
  query: string,
  apiKey: string,
  chunkEmbeddings: number[][],
): Promise<RagResult> {
  const qVec = await embedText(query, apiKey, 'RETRIEVAL_QUERY')

  const scored = chunkEmbeddings
    .map((vec, i) => ({ chunk: knowledgeBase[i], score: cosine(qVec, vec) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, rag.topK)
    .filter(x => x.score > 0)

  if (scored.length === 0) throw new GeminiError('unknown', '類似する文書が見つかりませんでした。')

  // 文書IDをコンテキストに含め、Geminiが参照IDを返せるようにする
  const context = scored
    .map(({ chunk }) => `[id:${chunk.id}] ${chunk.title}（${chunk.page}）\n${chunk.content}`)
    .join('\n\n')

  const prompt = `あなたは社内ナレッジ検索AIアシスタントです。以下の社内文書のみを情報源として、質問に日本語で回答してください。

${context}

質問：${query}

以下のJSON形式のみで返答してください（他のテキストは一切含めない）：
{"answerable":true,"answer":"回答文","usedSourceIds":["実際に根拠とした文書のidリスト"]}

ルール：
- answerable は、上記の文書に基づいて回答できる場合のみ true にする
- answerable が false の場合、answer は「この質問に関する情報は社内文書に見当たりませんでした」とし、usedSourceIds は [] にする
- usedSourceIds には回答の根拠として実際に使用した文書の id のみ含める（検索上位であっても使用しなかったものは含めない）`

  // 回答のモデルは固定しない。新しいキーでは古いモデルが使えなくなるため、共通部品
  // （`@/lib/gemini-model`）の候補を上から試し、使えなければ次の候補へ回す。
  // キーはヘッダー x-goog-api-key で送る（URL に入れない）
  type GenJSON = { answerable: boolean; answer: string; usedSourceIds: string[] }
  let parsed: GenJSON
  try {
    const { result } = await callGeminiWithFallback(
      async (model, signal) => {
        const genData = await fetchGenerateContent(
          apiKey,
          model,
          {
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: rag.temperature,
              maxOutputTokens: rag.maxOutputTokens,
              responseMimeType: 'application/json',
              responseSchema: RESPONSE_SCHEMA,
            },
          },
          signal,
        ) as { candidates?: { content?: { parts?: { text?: string }[] } }[] }
        const raw = genData?.candidates?.[0]?.content?.parts?.[0]?.text ?? ''
        // 応答が空・JSON で読めない時は、次の候補へ回す（別名の切り替わり先が形を崩すことがあるため）
        try {
          const json = JSON.parse(raw) as GenJSON
          if (typeof json?.answer !== 'string') throw new Error('shape')
          return json
        } catch {
          throw new GeminiCallError('bad_response')
        }
      },
      { availableModels: await getAvailableModels(apiKey) },
    )
    parsed = result
  } catch (e) {
    // 共通部品が原因を分けた案内文を持っている（キー誤り・上限・混雑・モデル非対応・通信）。
    // 生のエラーは URL などが混ざることがあるため、画面にもコンソールにも出さない
    if (e instanceof GeminiCallError) throw new GeminiError(FAILURE_CODE[e.kind], e.userMessage)
    throw new GeminiError('unknown', '回答を取得できませんでした。')
  }

  const answerable = Boolean(parsed.answerable)
  const usedIds: string[] = Array.isArray(parsed.usedSourceIds) ? parsed.usedSourceIds : []
  const sources = answerable
    ? scored
        .filter(({ chunk }) => usedIds.includes(chunk.id))
        .map(({ chunk }) => ({ title: chunk.title, page: chunk.page }))
    : []

  return { answerable, main: parsed.answer.trim(), sources }
}
