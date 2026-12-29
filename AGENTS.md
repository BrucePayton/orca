# Never steal focus

- Run tests and agent-launched apps with `ORCA_BACKGROUND_LAUNCH=1`. Never show, focus or activate windows on the user's desktop; use CDP screenshots of hidden renderers.

# Checks

CI runs everything on every push, and this machine is shared with other agents. Local checks only catch what you'd be embarrassed to push.

- Run `pnpm check:changed` once, right before pushing. Never `--no-verify`.
- While iterating, run only what you touched: `pnpm test <file> --maxWorkers=2`, `pnpm tc:node|tc:web|tc:cli`, `oxlint`/`oxfmt` on your files. Never run the full suite or tests for code you didn't change. That's CI's job ([details](.github/CONTRIBUTING.md#targeting-local-tests)).
- If a check fails, fix the cause before re-running. If it fails twice, stop and report.
- **Never run raw `tsc`** (`tsc`, `npx tsc`, `node_modules/.bin/tsc`, `pnpm exec tsc`). Use `pnpm tc:node|tc:web|tc:cli` (or `node config/scripts/typecheck/project-execution/run-typecheck-projects-in-parallel.mjs --project=...` when avoiding `pnpm`), which runs incremental `bun check`.

# Repo Rules

- **Tests are the exception.** Prove a change by running it (app via CDP screenshot, CLI, script), not by committing a test. Commit one only for logic where a silent regression is costly: parsers/codecs/round-trips, security boundaries (escaping, path traversal, auth, crypto), persistence/migrations/data loss, concurrency or state-machine invariants, cross-platform paths. It must call real code with minimal mocks, hardcode its expectations, and fail if the fix is reverted; prefer one invariant over many examples. Never test UI behavior ("button does X"), wiring/IPC glue, mock calls, copy, constants, or timing. Critical user flows belong in the golden E2E journeys (`tests/e2e/golden-journeys`), not unit tests. Delete low-value tests you touch instead of updating them. Perf contracts: `*.performance.test.*` only ([rules](./docs/agents-md-refs/test-antipatterns.md#perf-contracts)); more in [anti-patterns](./docs/agents-md-refs/test-antipatterns.md).

# Renderer store

Use `useAppStoreKey`, `useAppStoreEntry` or `useAppStoreFields` from `@/store/use-app-store-keys` for reactive reads and `appStoreActions` for commands. See [store guidance](src/renderer/src/store/AGENTS.md) when editing a store reader or writer, including in components.

# Design System

All UI work — layout, color, typography, spacing, component selection, UX behavior — must follow [`docs/STYLEGUIDE.md`](./docs/STYLEGUIDE.md). Use the tokens defined in `src/renderer/src/assets/main.css` (the canonical source) and the shadcn primitives in `src/renderer/src/components/ui/`. Don't invent new color values, font sizes, or shadow tiers when a documented one already covers the role.

# Electron UI Validation

- Always run tests and agent-launched apps in the background with `ORCA_BACKGROUND_LAUNCH=1`.
- Never steal monitor focus or reveal test windows: no `show()`, `showInactive()`, `bringToFront()`, `app.focus()`, or OS activation. Use CDP screenshots of hidden renderers.
- Keep native-focus and visible-window tests paused on the user's desktop; run them on an isolated display or CI.
- Rebuild modified launch-policy code before running an app (stale build wrappers are not safe).
- Use the `$electron` skill and Playwright CDP for rendered Orca UI checks. Do not use computer-use for Orca UI validation.
- Rendered UI E2E checks need an explicit, reproducible viewport and state.
- Screenshot presentational components without Electron: `pnpm fixtures:shot <id>` ([fixtures](docs/agents-md-refs/component-fixtures.md)).
- Screenshots/GIFs: dev build with seeded data, fixtures or mockups only; never real data.

# Code Style

## Avoid Comments

- Only use when code does not describe
- BE CONCISE. 1 LINE if possible (why not how)

# First Class Citizens

Every change must consider these areas:

1. Cross-Platform Support (mac/linux/windows)
   - Guard platform-specific behavior at runtime; use platform-aware shortcuts, paths, and existing process wrappers. Before changing platform-specific code, processes, shells, shortcuts, paths, or native modules, read [`docs/agents-md-refs/cross-platform-support.md`](./docs/agents-md-refs/cross-platform-support.md).
2. Remote hosts
   - Features should work locally and on remote hosts
3. Mobile
4. Folder Workspaces
   - Don't assume every workspace is a git worktree.

# Footguns

## Git / GitHub

If changing code around `git`, `gh`, source-control, or review behavior read [`docs/agents-md-refs/git-workflow.md`](./docs/agents-md-refs/git-workflow.md).

# Multi-Agent & Cross-Repo Collaboration (AIFutureCity × Web × Orca)

When collaborating across the three-repository ecosystem — **`ai-future-city`** (`/Users/aiassistant/Projects/MyProjects/AIFutureCity/ai-future-city`, master contract & gateway repo), **`Aifuturecity`** (`/Users/aiassistant/Projects/MyProjects/AIFutureCity-Web/Aifuturecity`, main Web portal), and **`orca`** (this repository, multi-agent execution host & Agent IDE runtime) — follow the full specification in `ai-future-city/docs/multi-repo-collaboration-spec.md` alongside all rules above:

1. **Baseline & Upstream Hygiene**
   - Default custom delivery baseline is `main` (`origin/main`), while `upstream/main` tracks `stablyai/orca`. Never force-overwrite `upstream/main` or pollute uncommitted work in the primary working tree.
   - Read-only analysis runs directly in the current workspace. Any code modification task must create an isolated worktree from updated `origin/main` (`git worktree add -b "wt/<task-name>" "$task_dir/worktree" origin/main`), and **must immediately clean up** (`git worktree remove`, `git worktree prune`, `git branch -d "wt/<task-name>"`) once merged.
2. **Minimize Upstream Intrusion**
   - Implement AIFutureCity integrations (gateway task/bridge adapters, Orca Bot `SOUL.md`/`MEMORY.md` sync hooks, CLI orchestration wrappers) modularly via CLI commands, plugins, or dedicated adapter modules rather than invasive edits to core Electron/renderer internals.
3. **Role Boundaries & Closed-Loop Handoff**
   - **Gemini · Neon (Analysis & Contract Design)**: Read-only architecture inspection, cross-repo contract verification (CLI/RPC payloads, worktree lifecycle, bot memory schema), and root-cause analysis; produces file boundaries and acceptance criteria without editing production code.
   - **Gemini · Carbon (Worktree Implementation)**: Implements changes inside an isolated `wt/*` worktree, passes `timeout 900 pnpm check:changed` (plus background `ORCA_BACKGROUND_LAUNCH=1` CDP/CLI proof when UI or runtime behavior changes), merges upon authorization, and cleans up the worktree immediately.
   - **DeepSeek (`deepseek-v4.1-flash`) / Codex (Independent Verification)**: Runs independent A-class (gate/contract) and B-class (live `ai-future-city` gateway `:3001` + Orca CLI/Bot runtime + `Aifuturecity` Web portal) end-to-end acceptance; reports minimal repros and concrete evidence on failure without directly merging business code.
4. **Serial Round Gate (Master-Initiated)**
   - Cross-repo rounds (`P0 / P1 / ...`) are initiated by `ai-future-city` with locked contracts first. Merge order for runtime bridge changes is: **Contract lock (`ai-future-city`) → Host/CLI capability ready & SHA locked (`orca`) → Gateway adapter & Web portal consumption (`ai-future-city` → `Aifuturecity`) → Joint acceptance & `wt/*` zero-residue check**. Do not start the next cross-repo round before the current round is jointly signed off.

<!-- orca:worker-routing:start -->

## Orca worker routing

- Follow the project’s explicit role assignments and provider restrictions first. Only delegate when permitted. Keep credentials and unrelated context out of worker prompts.
- For a new supervised worker, preview with `orca orchestration worker-start --role auto --spec "<task>" --dry-run`. Check the provider and model, then omit `--dry-run` to launch. Pin `--agent` if the provider must stay fixed. If routing is unavailable, use the project’s explicit agent and model.
- Choose `--role analysis` or `architecture` for Neon, `implementation` for Carbon, and `fix`, `review`, `acceptance` or `release` for Codex. For `test`, `docs` or `logs`, prefer DeepSeek when available. These are preferences and may change with quota and load.
- Keep workers at most two levels deep. Avoid duplicate investigations. Above 150,000 context tokens, summarize before handing off. After two failures, review the cause before retrying.
- Check outcomes and recorded usage with `orca orchestration worker-list --report usage --json`. Missing token counts are unknown.

<!-- orca:worker-routing:end -->
