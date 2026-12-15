// 埋め込みモデルと検索の設定場所。
// 回答のモデルは固定せず、共通部品（src/lib/gemini-model.ts）の候補を上から試す。
// 新しいキーで古いモデルが使えなくなっても、デモを直さずに済むようにするため。
export const GEMINI_CONFIG = {
  embeddingModel: 'gemini-embedding-001',
  apiBase: 'https://generativelanguage.googleapis.com/v1beta/models',
  rag: {
    topK: 3,
    temperature: 0.1,
    // 考える処理のあるモデル（候補の最後の別名の切り替わり先）は、考える分もこの上限に数える。
    // 1024 だと答えが途中で切れるおそれがあるため、余裕を持たせる
    maxOutputTokens: 2048,
  },
} as const
