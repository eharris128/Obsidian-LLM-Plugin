import { Notice } from "obsidian";
import { getErrorMessage, getErrorStatus } from "utils/errorUtils";
import { ClaudeCodeSetupError } from "services/ClaudeCodeLocator";
import { ProviderError } from "vendor/providers";

export function settingsErrorHandling(params: Record<string, unknown>) {
    const settings = Object.keys(params)
    const errors: string[] = []
    settings.map((setting) => {
        if(params[setting] === "quality") return;
        if(!params[setting]) {
            errors.push(`Request must include ${setting.toUpperCase()}`)
        }
    })

    return errors
}

export function errorMessages(error: unknown, params?: object) {
    const message = getErrorMessage(error);
    const status = getErrorStatus(error);
    if(message === "Incorrect Settings") {
        settingsErrorHandling((params ?? {}) as Record<string, unknown>).forEach(wrongSetting => {
            new Notice(wrongSetting)
        })
    }
    if (message === "Failed to fetch") {
        new Notice(
            "You must have GPT4All open with the API Server enabled"
        );
    }

    if(message === "No API Key") {
        new Notice("You must have an API key to access OpenAI models")
    }

    // New-style API key errors thrown by ChatContainer before making any API call.
    // The message already contains actionable text so we surface it directly.
    if (
        message.includes("API key configured") ||
        message.includes("No Mistral API key") ||
        message.includes("No Claude Code OAuth token")
    ) {
        new Notice(message, 8000);
    }

    // Claude Code isn't installed, is too old, or the location in settings is wrong: the message says what to do.
    if (error instanceof ClaudeCodeSetupError) {
        new Notice(error.message, 12000);
    }

    const lower = message.toLowerCase();
    const rateLimited = status === 429 || message.includes("Rate limit exceeded");
    const outOfCredit = status === 402 || lower.includes("credit balance") || lower.includes("insufficient credits") || lower.includes("billing");
    const badKey = status === 401 || lower.includes("authentication") || lower.includes("invalid x-api-key") || (lower.includes("api key") && lower.includes("missing"));

    // An error from a shared provider adapter already says what went wrong ("Couldn't reach ollama: …",
    // "ollama didn't start answering within 60 seconds"). The cases below have their own notices, so it
    // is only shown when none of them applies (a billing error would otherwise show twice).
    if (error instanceof ProviderError && !rateLimited && !outOfCredit && !badKey) {
        new Notice(message, 8000);
    }

    if (rateLimited) {
        new Notice(message, 8000);
    }

    if (outOfCredit) {
        new Notice("Your API credit balance is too low. Add credits at console.anthropic.com/settings/billing.", 10000);
    }

    if (badKey) {
        new Notice("Invalid or missing API key. Check your key in Settings → Model Providers.", 8000);
    }
}