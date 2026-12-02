# Provider Setup Guide

The LLM plugin supports multiple cloud and local providers. Each provider requires its own configuration.

API keys and tokens are stored in Obsidian's secret storage on your device, not in the plugin's `data.json`: in each provider's settings you choose a secret (or add a new one with a name and your key), and the plugin saves only its name. Keys saved by an older version are moved there automatically the first time the plugin loads; an older version of the plugin would ask for them again. Because secrets stay on the device, set them up again on each device you use (the plugin's data file no longer carries them).

## Cloud Providers

### OpenAI

**Models:** GPT-3.5 Turbo, GPT-4o, GPT-4o-mini, GPT-4.1 (nano/mini/full), o3, o3-mini, o4-mini, gpt-image-1

**Setup:**
1. Get an API key from [platform.openai.com](https://platform.openai.com)
2. In plugin settings under Model providers → OpenAI, use the button next to the API key to choose a secret, or add a new one (a name such as `openai-key` and your key)

**Features:**
- Chat completions (streaming)
- Image generation via gpt-image-1
- OpenAI Assistants integration

### Anthropic Claude

**Models:** Claude Fable 5.2, Claude Opus 5.5, Claude Sonnet 5.5, Claude Haiku 5.5, plus Claude Sonnet 4.6, Claude Opus 4.6 and Claude Haiku 4.5 (kept so a saved selection still works). New installs start on Claude Sonnet 5.5.

**Setup:**
1. Get an API key from [console.anthropic.com](https://console.anthropic.com)
2. In plugin settings under Model providers → Anthropic, use the button next to the API key to choose a secret, or add a new one (a name such as `anthropic-key` and your key)

**Features:**
- Chat completions (streaming)
- Claude Code agent mode (requires Claude Code installed from claude.com/claude-code; the plugin's OAuth token is only needed if Claude Code isn't already signed in on this computer). In the model dropdown, "Claude Code" runs Claude Code's own default model; "Claude Code - Fable 5.2 / Opus 5.5 / Sonnet 5.5 / Haiku 5.5" ask it for that model. The plugin doesn't pass `ANTHROPIC_API_KEY` to Claude Code, so it uses your Claude plan rather than billing an API key.

**Note:** The Temperature setting is not sent to any Claude model: the current Anthropic API version rejects a temperature on every one of them, so Claude always uses its default sampling (the setting says so when a Claude model is selected). It still applies to the other providers.

### Google Gemini

**Models:** Gemini 1.5 Flash/Pro, Gemini 2.0 Flash variants, Gemini 2.5 Flash/Pro, Gemini 3 Pro Preview

**Setup:**
1. Get an API key from [aistudio.google.com](https://aistudio.google.com)
2. In plugin settings under Model providers → Gemini, use the button next to the API key to choose a secret, or add a new one (a name such as `gemini-key` and your key)

**Features:**
- Chat completions (streaming)
- Automatic retry with exponential backoff for 429 rate limits

### Mistral AI

**Models:** Mistral Large, Medium, Small, Nemo, Magistral Medium/Small, Devstral Small, Codestral

**Setup:**
1. Get an API key from [console.mistral.ai](https://console.mistral.ai)
2. In plugin settings under Model providers → Mistral, use the button next to the API key to choose a secret, or add a new one (a name such as `mistral-key` and your key)

**Features:**
- Chat completions (streaming)
- Uses the OpenAI SDK with Mistral's base URL

## Local Providers

### Ollama

**Models:** Dynamically discovered from your local Ollama installation

**Setup:**
1. Install Ollama from [ollama.com](https://ollama.com)
2. Pull models you want to use: `ollama pull llama3`
3. In plugin settings, configure the host (default: `http://localhost:11434`)
4. Click "Discover Models" to detect available models

**Features:**
- Chat completions (streaming)
- Automatic model discovery
- No API key required

### GPT4All

**Models:** 13 built-in models including Mistral Instruct, GPT4All Falcon, Llama variants, and more

**Setup:**
1. Download GPT4All from [gpt4all.io](https://gpt4all.io)
2. Download models through GPT4All's model browser
3. In GPT4All settings, enable "Enable Local Server" (runs on port 4891)

**Features:**
- Chat completions
- Optional streaming mode (toggle in plugin settings)
- No API key required
