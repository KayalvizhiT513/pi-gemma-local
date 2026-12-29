# How I set up a local coding agent on a Mac with 24 GB of memory

I use **Pi** in the terminal, **LM Studio** to run **Gemma 4 12B QAT**, and a small TypeScript extension to handle tool calls that arrive as plain text. The model runs on my Mac. There is no extra model or proxy in the loop.

I tested this setup on macOS with the managed Pi 1.12.0 installation and Node.js 24. The extension reads Pi's installed adapter and schema compiler directly. Other versions and installation layouts may need changes.

Already using Pi and LM Studio? [Install the normalizer](#install-normalizer).

## 1. Download LM Studio and Gemma

1. [Download LM Studio for macOS](https://lmstudio.ai/download), install it and open the app.
2. In Discover, search for [lmstudio-community/gemma-4-12B-it-QAT-GGUF](https://huggingface.co/lmstudio-community/gemma-4-12B-it-QAT-GGUF).
3. Select **Q4_0** and download `gemma-4-12B-it-QAT-Q4_0.gguf`. QAT means quantization-aware training. This file occupied about 6.5 GiB on my Mac. The running model also needs memory for its context and working buffers.
4. Load the model. For a single coding session on 24 GB, I recommend starting with one concurrent prediction and a context length of 32,768. Check macOS Activity Monitor while working. If memory pressure rises, reduce the context to 16,384 and match Pi to the new capacity in step 4.
5. Open the [Developer tab](https://lmstudio.ai/docs/developer/core/server), set the port to **1234** and switch on **Start Server**. Keep network sharing off. This guide assumes a local server without API authentication.

In Terminal, check the server.

```bash
curl -fsS http://127.0.0.1:1234/v1/models
```

Look for the exact ID `google/gemma-4-12b-qat`. The extension selects that ID explicitly. If the server lists a different ID, check the loaded model and set its identifier to match before continuing.

## 2. Install Pi and the supporting tools

Install [Node.js 24](https://nodejs.org/en/download) and use the [official Pi installer](https://pi.dev/). The managed installation matters because this extension looks under `~/.pi/agent/install/releases/`. The installer downloads the current release.

```bash
curl -fsSL https://pi.dev/install.sh | sh
```

Open a new terminal and check the installation.

```bash
pi --version
node --version
```

Pi uses `fd` for file searches and `rg` for text searches. If Pi hasn't supplied them, install both with [Homebrew](https://brew.sh/).

```bash
brew install fd ripgrep
```

## 3. Why I added a normalization layer

During a repository inspection I asked Pi to locate a Python calculation entry point. Gemma wanted to list the current directory. Sometimes LM Studio returned an OpenAI-style structured tool call. Other times the model's call arrived as ordinary assistant text, so Pi had nothing to dispatch.

[Gemma's documented format](https://ai.google.dev/gemma/docs/core/prompt-structure) uses a special token around string values.

```text
<|tool_call>call:ls{path:<|"|>.<|"|>}<tool_call|>
```

Replaying the failed request produced this variant.

```text
<|tool_call>call:ls{path:"."}<tool_call|>
```

My original parser stopped at offset 25, the opening double quote. The extension now understands both string forms. It runs after Pi decodes the stream and before Pi executes tools.

```text
Pi sends the request → LM Studio runs Gemma
                         ↓
Pi decodes the response → extension checks raw calls → Pi executes tools
                         ↑                            ↓
                    next model turn ← tool results ───┘
```

The extension preserves reasoning and prose, handles markers split across chunks, and checks recovered calls against the tools enabled for that request. Structured calls take precedence to avoid executing a raw copy twice. An invalid raw batch is rejected. An isolated malformed call to a known tool can trigger one regeneration per agent run through Pi's turn_end hook.

The checks for quoted syntax, code blocks and ambiguous prose are conservative heuristics. They cannot establish that a command is safe. A schema-valid shell command can still change files or access the network. I start unfamiliar repositories with read-only tools and review changes before committing.

<a id="install-normalizer"></a>
## 4. Install the Gemma tool-call normalizer

The normalizer is a Pi extension. Pi loads it from `~/.pi/agent/extensions/gemma-tool-normalizer.ts` at startup. It registers a separate provider called **`gemma-local`**. Selecting `lmstudio` directly bypasses the normalizer.

Close active Pi sessions. In Terminal, download the extension and installer once.

```bash
git clone https://github.com/KayalvizhiT513/pi-gemma-local.git
cd pi-gemma-local
```

If you already downloaded the ZIP, open the extracted folder in Terminal instead. Review [setup.mjs](setup.mjs) and [gemma-tool-normalizer.ts](gemma-tool-normalizer.ts), then choose **one** installation method.

### Option A · Install the extension and configure Pi (recommended)

**Use the context available to one request.** Search LM Studio's model-load log for `n_ctx_slot`. My log showed `n_slots = 4, n_ctx_slot = 31488`. My original Pi configuration used 32,768. The following preset aligns Pi with the measured 31,488 tokens. Your value may differ.

```bash
node setup.mjs 31488
```

If your log shows 32,768 per slot, run `node setup.mjs 32768` instead. Rerun setup after changing the server capacity. The supplied preset accepts capacities of at least 16,384 tokens.

| Setting | My recommended preset |
| --- | --- |
| Local endpoint | `http://127.0.0.1:1234/v1` |
| Model | `google/gemma-4-12b-qat` |
| Context per request | 31,488 tokens |
| Maximum output | 4,096 tokens |
| Compaction reserve | 8,192 tokens |
| Recent history to retain | 8,192 tokens |

The script backs up existing files under `~/.pi/agent/gemma-backup-<timestamp>/`. It merges the LM Studio model into `models.json`, adds a model-specific compaction override in `settings.json`, and copies the extension into `~/.pi/agent/extensions/`. It preserves a global preference to disable automatic compaction. The local API key placeholder is for an unauthenticated loopback server. Keep backups private.

For this preset, automatic compaction can start after 23,296 estimated tokens when enabled. The reserve controls when Pi tries to summarize. It doesn't guarantee a particular response length. I reduced recent history because retaining 20,000 tokens left Pi with nothing eligible to summarize in one tool-heavy session.

### Option B · Add only the extension to an existing Pi setup

Use this method if you already have a managed Pi installation and `~/.pi/agent/models.json` defines `providers.lmstudio` with the OpenAI completions API and model ID `google/gemma-4-12b-qat`. This leaves your provider and compaction settings unchanged.

Run these commands from the downloaded repository. The copy command asks before replacing an existing extension.

```bash
mkdir -p "$HOME/.pi/agent/extensions"
cp -i gemma-tool-normalizer.ts "$HOME/.pi/agent/extensions/gemma-tool-normalizer.ts"
```

## 5. Verify the installation

After either method, start a fresh Pi process to check that the installed file matches the downloaded copy and the provider is registered.

```bash
cmp gemma-tool-normalizer.ts "$HOME/.pi/agent/extensions/gemma-tool-normalizer.ts" && echo "Extension file verified"
pi --list-models gemma-local
```

Look for `gemma-local` and `google/gemma-4-12b-qat` on the same row. You can now use this provider from any project directory. Pi loads the extension automatically, so there is no separate process to start.

### Optional regression tests

The included tests use synthetic responses, temporary files and a harmless shell command. They exercise read, grep, find, ls, bash, edit and write. PowerShell receives schema checks only. The lifecycle test checks that two malformed responses result in one retry and zero tool executions.

```bash
node test.mjs && node lifecycle.mjs
```

For a live check, open a trusted project and start Pi with only inspection tools enabled.

```bash
pi --provider gemma-local --model google/gemma-4-12b-qat --tools read,grep,find,ls
```

Ask Pi to list the top-level files, read the README and identify the project's entry point with evidence. Check that Pi shows actual tool executions. In my repository test, Pi completed eight tool calls without errors.

## 6. Start coding and continue a session

Start LM Studio's server first. Run this from the project directory to enable failure diagnostics for this invocation.

```bash
PI_GEMMA_DEBUG=1 pi --provider gemma-local --model google/gemma-4-12b-qat
```

Rejected calls are logged to `~/.pi/agent/gemma-errors.jsonl` with raw text, offset, reason and expected schema. Arguments can include sensitive source code, commands and credentials. Omit `PI_GEMMA_DEBUG=1` for routine use. Press **Esc** to interrupt a query.

To continue the most recent session, return to the same project directory and run

```bash
pi -c
```

Debug mode applies only to the command where it is set. Use `PI_GEMMA_DEBUG=1 pi -c` to continue with diagnostics.

## Troubleshooting

| Symptom | What helped |
| --- | --- |
| The provider is missing | Check the managed install, model ID and extension load errors. Restart Pi after setup. |
| A reply is empty or stops after one token | Check the server log for the requested output limit. Start a fresh session with `/new` if necessary. Avoid unrestricted `ls -R` on large repositories. |
| Compaction says the session is too small | Check the model override and restart Pi. Try `/compact` if there is enough older history to summarize. |
| Reasoning level medium is unsupported | My LM Studio version fell back to on. This warning alone did not explain the one-token reply. |
| Tests fail after updating Pi | Check the managed release layout and adapter imports. Rerun both suites before using write access. |

## Sharing the project

Share the source, tests and this guide in a separate repository. Download model weights from the linked model page. Never include personal Pi configuration, backups, credentials, prompts, session exports, raw streams, logs or the contents of a private project. Choose a license for your own code before inviting reuse.
