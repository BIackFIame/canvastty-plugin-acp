# CanvasTTY ACP

**Install in [CanvasTTY 2.0.0](https://github.com/howdeploy/CanvasTTY/releases/tag/v2.0.0)** · Plugin 0.1.1 · API v2

In **Settings → Plugins**, paste `https://github.com/BIackFIame/canvastty-plugin-acp` and choose **Inspect**. Review the permissions before installing. To start the service, review its native code separately under **Settings → Agents → Extension native code**.

The bundled base protection code follows CanvasTTY v2.0.0 (e007632).

[English](README.md) · [Русский](README.ru.md)

Conversations with ACP agents (Agent Client Protocol: JSON-RPC over the agent's stdio) in a CanvasTTY canvas app. Needs CanvasTTY with plugin services (manifest `apiVersion: 2`).

## What it does

- **Agents it finds on PATH** (nothing is installed, nothing is run to detect): Kimi CLI (`kimi acp`), Cursor Agent (`cursor-agent acp`), Gemini CLI (`gemini --experimental-acp`), Qwen Code (`qwen --experimental-acp`), OpenCode (`opencode acp`), Claude Code through `claude-agent-acp` / `claude-code-acp`, Codex through `codex-acp`. **Other** takes the full path of any ACP command.
- The ACP client runs in the plugin **service**: it starts the agent as its own child in its own process group, in the project folder you enter, and stops the whole group when the conversation closes or CanvasTTY stops the service. It offers the agent no file or terminal access of its own (`fs` and `terminal` capabilities off) and never starts a sign-in (only Cursor's documented existing-login check).
- **Account and model**: an agent runs on its own sign-in, or on an API key saved in this plugin (Keys; encrypted by CanvasTTY, passed only to that agent as its variable, masked in everything the page shows and registered for CanvasTTY's redaction). Before the first prompt you confirm agent · account · model; if the agent switches model later, prompts wait for a new confirmation and a running turn is cancelled.
- **The canvas app**: streamed answer, plan, tool calls with commands and diffs, permission requests answered **Allow once** or **Reject once** only (never "always"), **Cancel turn**, several conversations as tabs.
- **Base protection** (on by default, switch in the page): CanvasTTY core's tier-1 deny rules — sudo and other elevation, piping into a shell, download-and-run, disk commands, fork bombs, writes or deletes outside the project folder, deletes or moves of a path held in a variable it cannot resolve, and access to CanvasTTY's own tokens, secret stores and sockets — answer a permission request before you see it (reject once). CanvasTTY core does not let plugins ask its decision hooks or base protection, so the same rules are copied into `src/safety` (from core `v2.0.0`; only an import differs). `tests/base-protection-parity.test.mjs` checks the copy against every case of the core's own base-protection tests (`tests/fixtures/base-protection-cases.json`), and with `CANVASTTY_REPO` set against the core live and file by file. Tool input over 16 KiB keeps its `command`, `args`, `cwd` and path fields, so the check still sees the target; an edit, move, delete or command whose own command or target is too large to read is rejected.
- **Profile: the agent's own config.** CanvasTTY's launch profiles (normal, auto, YOLO…) and hooks do not reach an ACP agent; it follows its own permission settings, and each conversation says so next to the account.

## Limits

At most 8 conversations at once (a closing one counts until its agent has stopped). A prompt has up to 65 536 characters; a transcript keeps the last 300 items (a permission still waiting is never dropped) and an answer its last 100 000 characters. Between the service and CanvasTTY a frame is at most 1 MiB, a host call fails after 30 s or past 64 in flight, and while CanvasTTY is not reading, waiting events and logs are capped at 8 MiB (the oldest dropped with a warning; answers are never dropped).

No session resume (`session/load`), no MCP servers passed to the agent, no images or files in prompts, conversations end with CanvasTTY. Agent thoughts and raw tool output are not shown. Not verified on Windows (process-group cleanup).

## Build and test

```sh
npm run build         # esbuild: services/acp.mjs, app/acp.js; stamps coreFiles
npm run typecheck
npm test              # CANVASTTY_REPO=/path/to/CanvasTTY also runs core's validator and supervisor
```

Tests use a fake ACP agent (`tests/fixtures/fake-acp-agent.mjs`).

## Verify a checkout

From the repository root with Node.js 24, run the focused check or the full suite.

```sh
# Check the client against a test agent
node --experimental-strip-types --test tests/acp-client.test.mjs

npm test
```

After editing source files or either README, run `npm install`, then `npm run build` and repeat `npm test`. The build refreshes file sizes and SHA-256 digests in the [manifest](canvastty.plugin.json).

To run integration checks, point to a local CanvasTTY checkout at tag `v2.0.0`.

```sh
CANVASTTY_REPO=/path/to/CanvasTTY npm test
```
