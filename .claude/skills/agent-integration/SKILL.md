---
name: agent-integration
description: >
  Use when working on easy_labeling's AI agent bridge (MCP): adding or changing an agent tool, the
  easy-labeling-mcp.exe server (crates/el-mcp), the named-pipe protocol (crates/el-agent-protocol), the
  app side (src-tauri/src/agent.rs, src/bootstrap/agent-*.ts, src/features/agent/agent-api.ts), the
  approval dialogs, busy/Stop rules, the MCP sidecar in the installer, or tests/e2e/agent-desktop.spec.ts.
---

# Agent bridge (MCP)

User guide: `docs/AGENT_MCP_GUIDE_KO.md`. Plan, decisions (D1-D9) and per-stage results: `docs/AGENT_MCP_PLAN_KO.md`. The skills agents install to use the tools: `skills/` (one `easylabel-*` folder per task, index in `skills/README.md`, measured numbers in their `references/measurements.md`); a tool change that alters a recipe, a default or a measured number updates them in the same change (AGENTS.md "Skills 유지 규칙").

## Path of one call

```
agent --stdio MCP--> easy-labeling-mcp.exe (crates/el-mcp: schema, forward, PNG -> image content)
      --named pipe frames--> src-tauri/src/agent.rs (prepare: approvals, path checks; eval; time limits)
      --eval window.__easyLabelingAgent.dispatch--> src/main.ts (lazy import) -> bootstrap/agent-runtime.ts
      -> features/agent/agent-api.ts (serial queue, startBy, busy, Stop) -> bootstrap/agent-tools-*.ts
      -> the controllers' own functions (the same ones the buttons call)
      --invoke agent_reply / agent_reply_bytes / agent_progress--> back the same way
```

- The page is the only place with app logic. `el-mcp` forwards; `agent.rs` only checks paths, asks the person, and times out.
- Tools call what the app's buttons call. When a button handler holds the logic, move it into a function the button and the agent both call and give it a return value (see `RefineAgentApi`, `AutomationAgentApi`, `InferenceAgentApi`, `EventManager.openImageFolder`); keep the button's behaviour byte-for-byte and prove it with that area's existing e2e.
- A page call never opens `confirm`/`alert`/`prompt`: WebView2 dialogs stall the page and the call times out. Ask the person through `agent_confirm` (`easyLabelingAgentBridge.confirm`, a native rfd dialog) and pass that function into the code that used `windowRef.confirm`.
- One tool call is one undo step. Several edits in one call go through `runAsOneHistoryStep`; after an edit call `afterEdit()` (`EventManager.syncAfterEdit`) so the label list and undo buttons follow.
- The person's controls live in the MCP panel (`src/bootstrap/agent-panel.ts`, `#agentPanel`, a docked third column of `.app-workspace` while open, opened from the rail's `MCP` button or the status-bar indicator): permissions reach the dispatcher as `host.access()` (agents off / read-only) and the `confirm` wrapper (folder-wide changes blocked); every finished call reaches `host.record()` for the activity list. Connection status comes from `agent_status` (pipe state, last call and the MCP client's `clientInfo`, which `el-mcp` sends in `hello`).
- Versions: `crates/el-mcp/build.rs` bakes package.json's version into the server (`MCP_VERSION`, also its MCP `serverInfo`). `el-mcp` adds `appVersion`/`mcpVersion` (and `versionWarning` when they differ) to `app_state` from the app's `hello`, and appends the warning to error messages. A changed frame format still bumps `PROTOCOL` (`version_mismatch`).
- Lifetime: `el-mcp`'s `exit_with_app` looks for the app every 2 s, then holds one idle pipe connection (hello only); when the app's end closes (exit or crash) the server exits, so no server outlives the window. Without an app it keeps waiting (tools answer `app_not_running`). `agent-desktop.spec.ts` covers both.

## Channels (several windows, one agent each)

- Each window listens on one agent channel: `el_agent_protocol::pipe_name(channel)` is the base pipe for channel 1 and `<base>-<n>` up to `MAX_CHANNEL` (8). `agent.rs` `start()` claims the first free one (`first_pipe_instance`); `agent_set_channel` (MCP panel `#agentChannelSelect`) moves the window, bumping a `watch` generation that ends the old listener and connections, which first get a `bye` frame. `el-mcp` picks its channel from `--channel N` / `EASY_LABELING_AGENT_CHANNEL` (default 1); on `bye` its `exit_with_app` keeps polling instead of exiting, and a call in flight answers `app_not_running`. The hello reply carries `channel`, which `el-mcp` adds to `app_state`.
- `client-configs.ts` `mcpClientSetup(client, path, channel)` gives channel n > 1 its own entry (`easy-labeling-<n>`, `--channel <n>`).
- Two windows on one folder overwrite each other's saves: `claim_folder` (main.rs) holds a no-share lock file in `%TEMP%\easy-labeling-folder-locks\` per open folder (released with the process); the page warns on a conflict (`getNativeBridge("folder-lock")`) and `prepare()` passes `openElsewhere` so `open_folder` returns a `warning`.
- Overview (MCP panel `#agentChannelList`, `channelRows` in `agent-panel.ts`): `agent_channels` returns this window's `summary()` plus each other channel's answer to a `status` frame (1 s limit; no answer = `unknown`, an older version). Attached agents are the servers' idle `exit_with_app` connections: after MCP `initialize` (`ServerHandler::initialize` in `el-mcp` stores the client) they send a second hello with `attached: true` and the client; the app lists them in `Status.agents` until the connection closes. The folder comes from `claim_folder` (`crate::open_folder()`).
- One window still runs one call at a time on one canvas; parallel work means more windows, not more connections.

## Every MCP client, not only Claude

- `portable_schema()` in `el-mcp` rewrites each tool's input schema to plain JSON Schema (no `$ref`/`$defs`/`$schema`/`format`, one `type` per field, untyped values as `string`) because Gemini and OpenAI-compatible clients refuse the rest; `schemas_are_plain_enough_for_every_client` checks all tools. A field the page reads as text or number (class ids) stays `serde_json::Value` in Rust and is described as a string.
- Long calls send a progress heartbeat every 15 s when the client gave a progress token (clients with a tool time limit extend it on progress).
- Registration snippets per client (Claude Code, Claude Desktop, Cursor, VS Code, Windsurf, Codex, Gemini CLI, OpenCode, LM Studio, other) come from `src/features/agent/client-configs.ts`; keep `docs/AGENT_MCP_GUIDE_KO.md`'s table in step with it.

- Keep results small: SEM images hold thousands of boxes. A tool that returns a box list pages it with `listPage(items, args, defaultLimit)` (`agent-api.ts`; `offset`/`limit`, max 5000, 0 = counts only) and always returns the totals; a tool that changes boxes offers `dryRun` when the app can compute the result without applying it.
- `portable_schema()` also flattens `anyOf: [{$ref}, {type: null}]` (an `Option<Struct>` argument such as `region`).

## Adding a tool

1. Page: add it to the matching `src/bootstrap/agent-tools-*.ts` (`state`, `edit`, `refine`, `auto`, `segmentation`; mask tools check `session.workflow` and read the mask through `getSegmentationDocumentSnapshot`, returning regions from `domain/annotations/mask-regions.ts`, never pixels) as `{ changesApp, run(args, { signal, progress }) }`. `changesApp: true` for anything that changes what the app shows or holds (refused while the person is busy or paused). Read arguments with `optionalArg`, `checkBox`, `checkClassId`; throw `AgentToolError(code, message)` with a code from `AgentErrorCode` (`not_found`, `invalid_args`, `busy`, `declined`, ...). Return plain JSON, or `AgentImageResult` for a PNG.
2. Server: add an args struct (`#[serde(rename_all = "camelCase")]`, `schemars` descriptions written for the model) and a `#[tool]` method that calls `forward("<name>", ...)` to the matching router in `crates/el-mcp/src/main.rs`. Routers are combined in `EasyLabeling::new()`; `#[tool_handler(router = self.tool_router)]` must stay (the default reads only the first router). Add the name to the test list there. An `Option` that must stay "omitted" rather than `null` needs `skip_serializing_if`.
3. Rust side, only if needed: a path check or approval in `prepare()`, a time limit in `time_limit()` (the default is 30 s; long work there or progress).
4. Tests: a unit test next to the tool file (fake controller APIs), and a step in `tests/e2e/agent-desktop.spec.ts` that calls it through the real exe and checks the app with `__easyLabelingTestApi` or the files.

## Segmentation tools and live view

- `agent-tools-segmentation.ts` holds the mask tools. Mask math lives in DOM-free `src/domain/annotations/mask-*.ts` (`mask-regions` labelling, `mask-compare` scores, `mask-paint` shapes, `mask-fit` crops/edgeFit/snap, `mask-analysis` checks and clean-up); the tools only read the mask (`getSegmentationDocumentSnapshot`) and write it back through `editSegmentationMask(mutate)`, which records one undo step.
- AI tools reach EdgeSAM through `prepareSegmentationAi` / `decodeSegmentationAi` (no prompt overlay or preview of the person's AI Select); a box prompt passes `roi` so the worker restores only that rectangle. Results are kept as box-sized `Crop`s, never whole-image masks, and applied by `resultId`.
- Live view (MCP panel, `settings().liveView`): `withBoxReveal` in `agent-runtime.ts` hides and re-shows boxes a Detection tool added; segmentation AI tools draw each result through `beginSegmentationLiveEdit` / `liveSegmentationEdit` / `endSegmentationLiveEdit`, which restore the mask before the tool applies its result, so results and undo are the same with it on or off.
- Folder runs on mask files (`clean_masks` with `scope`/`sample`/`images`) compute everything first, ask through `confirm`, back up under `mask/.easy-labeling/clean-masks-<time>`, then write, like the label folder runs.
- The MCP server sends omitted `Option` arguments as `null`: test optional arguments with `== null`, never `=== undefined`.
- Measure changes on the reference sets: `scripts/bench/make-reference-dataset.mjs` (boxes, `label_gt`) and `make-mask-reference-dataset.mjs` (masks, `mask_gt`, needs `npm run build`), scored with `compare_labels` / `compare_masks`.

## Seams and checks

- `EASY_LABELING_AGENT_PIPE` picks the pipe base for both the app and the server; the desktop e2e fixture gives every test app its own. `EASY_LABELING_TEST_AGENT_APPROVE=accept|decline` answers the approval dialogs.
- Build: `npm run tauri:dev` (app) and `cargo build -p el-mcp` (server, `target/debug/easy-labeling-mcp.exe`), then `npx playwright test tests/e2e/agent-desktop.spec.ts --project=chromium`. If `tauri:dev` cannot rename the exe (a running debug app holds it), run the specs with `EASY_LABELING_TAURI_EXE=target/debug/easy-labeling.exe`.
- `cargo clippy -p easy-labeling -p el-agent-protocol -p el-mcp --all-targets -- -D warnings` and `cargo test -p el-agent-protocol -p el-mcp` (Windows only: named pipes; CI runs them in the `desktop` job).
- Installer: `src-tauri/tauri.bundle.conf.json` adds the sidecar (`bundle.externalBin`) and stages it with `scripts/stage-mcp-sidecar.mjs`; `tauri:dist:win` and `release:tauri` pass it. The base `tauri.conf.json` has no sidecar, so `tauri:dev`, clippy and CI need no prebuilt server.
- A real agent check without touching the person's setup: start the app with the pipe and approve seams set, write an MCP config pointing at the server with the same `EASY_LABELING_AGENT_PIPE`, and run `claude -p --strict-mcp-config --mcp-config <file> --allowedTools ...`.
