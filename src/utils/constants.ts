// Obsidian registered view type for the LLM widget (sidebar + tab).
export const TAB_VIEW_TYPE = "tab-view";

// Obsidian registered view type for the Chats panel (sidebar leaf listing all conversations).
export const CHATS_VIEW_TYPE = "llm-chats-view";

// Obsidian registered view type for the Chat Details panel (right sidebar, live chat context).
export const CHAT_DETAILS_VIEW_TYPE = "llm-chat-details-view";

export const claude = "claude"
export const claudeCode = "claudeCode"
export const openAI = "openAI"
export const gemini = "gemini"
export const GPT4All = "GPT4All"
export const ollama = "ollama"
export const lmStudio = "lmStudio"
export const mistral = "mistral"

export const claudeCodeEndpoint = "claudeCodeAgent"

export const claudeFable52Model = "claude-fable-5-2"
export const claudeOpus55Model = "claude-opus-5-5"
export const claudeSonnet55Model = "claude-sonnet-5-5"
export const claudeHaiku55Model = "claude-haiku-5-5"
// Previous generation — kept so a model saved in someone's settings still resolves.
export const claudeSonnet46Model = "claude-sonnet-4-6"
export const claudeOpus46Model = "claude-opus-4-6"
export const claudeHaiku45Model = "claude-haiku-4-5-20251001"
// Cheapest current model: the API-key check only needs a 1-token reply.
export const claudeValidationModel = claudeHaiku55Model
export const gemini2FlashStableModel = "gemini-2.0-flash"
export const gemini2FlashLiteModel = "gemini-2.0-flash-lite"
export const gemini25ProModel = "gemini-2.5-pro"
export const gemini25FlashModel = "gemini-2.5-flash"
export const gemini25FlashLiteModel = "gemini-2.5-flash-lite"
export const gemini3ProPreviewModel = "gemini-3-pro-preview"
export const geminiFlashLatestModel = "gemini-flash-latest"
export const geminiFlashLiteLatestModel = "gemini-flash-lite-latest"
export const openAIModel = "gpt-4o"

export const messages = "messages"
export const assistant = "assistant"
export const chat = "chat"
export const images = "images"
