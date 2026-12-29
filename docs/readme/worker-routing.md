# Worker routing and usage

Use the updated Orca CLI and runtime together. Routing applies to new supervised workers started with `--role`. Existing terminals, retries, direct agent launches and provider-internal subagents keep their normal behavior.

## Preview a decision

```sh
orca orchestration worker-start --role auto --spec "Review the access rules" --dry-run --json
orca orchestration worker-start --role implementation --agent antigravity --spec "Add export" --context-tokens 160000 --dry-run
```

To start, omit `--dry-run` from a coordinator. The CLI evaluates load again at launch. Pin `--agent` to restrict the provider, or use the existing explicit `--agent`, `--model` and `--effort` flags without routing for an exact selection. Failure to find an eligible candidate stops the launch. Use the CLI connected to the execution runtime for remote routing. Paired `--on` launches still require explicit selection.

| Role                   | Preferred agent                                                  | Effort           |
| ---------------------- | ---------------------------------------------------------------- | ---------------- |
| analysis, architecture | Gemini Neon                                                      | medium, high     |
| implementation         | Gemini Carbon                                                    | medium           |
| fix, review            | Codex                                                            | medium, high     |
| acceptance, release    | Codex                                                            | medium, low      |
| test, docs, logs       | DeepSeek Harness when Chat and balance are available, then Codex | medium, low, low |

Auto matches Chinese and English keywords in the title or the first 2,048 characters of the spec. Unmatched work prefers Codex. Complex medium tasks request high. Models and effort levels come from the launch catalog. The routing decision does not grant permission to delegate, publish or change providers beyond project rules.

## Budget controls

- Use the largest current percentage among a provider’s applicable windows. Gemini uses its own buckets. Readings older than 15 minutes and expired windows are unknown. The preview shows unknown values explicitly.
- From 50% used or above 150,000 supplied context tokens, reduce noncritical effort one level. From 70%, prefer another eligible provider. From 85%, reserve capacity for architecture, review and acceptance. At 100%, exclude that provider.
- Deprioritize providers with three or more working agents and exclude them at five. These are snapshots, so concurrent launches can race. The runtime limits routed workers to depth two and still enforces stricter host settings.
- For a named run or existing task, examine the six latest settled successes or failures on the latest worker page. Penalize a provider with at least three routed samples for this role and at least half failed. Two consecutive failures of this task on one provider weigh more heavily.

## Inspect results

```sh
orca orchestration worker-list --report usage --limit 10 --json
```

The report follows worker-list scope and pagination. It shows dispatch timing, role, model and effort when known. Success rate excludes canceled and pending attempts. Observed token totals include input, cache reads, cache creation and output on timestamped assistant messages within a completed dispatch, from one transcript page of up to 100 messages. Check `usage.limited` and `measured` for coverage. Missing transcripts produce nulls. These totals cannot establish billed cost. No prompt or transcript text is saved by the router.

## Project onboarding

Orca appends a marked block to the registered project root’s `AGENTS.md` when adding, creating, cloning or importing projects on the host. The file is a normal uncommitted project change. Existing marked blocks remain intact. A project can opt out by keeping a marker such as `<!-- orca:worker-routing:disabled -->`. Registration skips filesystem roots, the home directory, SSH references on the client, linked files, non-UTF-8 content and files above 1 MiB. A write failure does not prevent registration. Existing catalog entries are not scanned at startup.
