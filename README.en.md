# dsh-loom

**Local cross-session memory for DeepSeek Harness (DSH)** — remember facts, update knowledge, connect the history of work, and flag conclusions whose premises have changed.

`v1.2.1` · schema v20 · 54 test suites · MIT · [中文](README.md) · [Technical documentation](docs/TECHNICAL.md)

---

## What it is

DSH's context compaction answers "does this turn fit?" It does not answer "what happened to that thing later?" dsh-loom adds that layer: a local, traceable memory store that updates when facts change.

- Local data in `~/.dsh/memory/loom.db` (SQLite) and append-only session files.
- Each memory can point back to source lines.
- Conflicts do not overwrite: old rows become `superseded` with `valid_to`, new rows take over.
- Automatic injection stays deliberately small. Default `on_demand` gives a hint; optional `directInject` injects the top-1 note excerpt directly.

It is **not** a general knowledge-base QA system, an enforced-rule engine (use AGENTS.md/skills for hard rules), or a cloud sync layer.

---

## Capabilities

| Capability | What it does |
|---|---|
| Cross-session facts / preferences / lessons | `memory_remember`; stable preferences have their own layer |
| Knowledge updates | conflicts/supersedes retain `memory_history` and version edges |
| Process threads | observations → threads with goal/start/end/nodes/conclusion/todos |
| Projects | threads linked by `part_of`; "what's in flight / blocked / done" |
| Derived-conclusion checks | `derived_from` edges; conclusion flagged【needs review】when a premise is superseded |
| Three-channel retrieval | FTS5 + BGE-M3 vectors + optional sparse channel; RRF fusion, rank, MMR |
| Context-aware auto-injection | recent dialogue; LLM rewrite for follow-ups; fallback to previous query |
| Hint / direct injection | `on_demand` hint by default; `directInject` injects top-1 title + ≤300-char excerpt |
| Recoverable lifecycle | GC archives first, restore available; restore repairs FTS/vector/pending |

---

## Requirements

| Item | Requirement |
|---|---|
| DSH | `^0.3.0-rc.1 \|\| ^0.4.0-rc.1` (0.3 and 0.4; verified on 0.4.0-rc.1) |
| OS | Windows / macOS / Linux; uses Node's built-in `node:sqlite` |
| Disk | empty DB ~1 MB; ~5 MB per 1k memories; BGE-M3 ~2.27 GB |
| Network | not required at runtime; needed only to download the embedding model |

Hard dependencies: `@deepseek-ai/schemastery`, `sqlite-vec`.
`@huggingface/transformers`, `onnxruntime-node`, `sqlite-vec-windows-x64` are optional; the plugin still starts without them but vector capability degrades. See [src/docs/INSTALL.md](src/docs/INSTALL.md).

### Install from source

```bash
git clone https://github.com/Ryan225wang/dsh-loom.git
cd dsh-loom

# NEVER pass --omit=optional: the vector channel would fail silently
npm install

# source: src/ ; installable artifact: dist/dsh-loom/
# after editing src/lib/**, sync it to dist/dsh-loom/lib/**
# tests (54 suites)
cd src && node --experimental-sqlite test/run.mjs
```

Install `dist/dsh-loom` through DSH's `plugin_manager` as a link install (not npm). Restart DSH or open a new session after installing/enabling so the tool list refreshes. A disable→enable reload in the middle of an active turn can briefly cause `unknown tool "memory_search"`; avoid reloading during a running turn.

### Optional: enable vector retrieval (BGE-M3)

Put the `aapot/bge-m3-onnx` export under `~/.dsh/memory/models/bge-m3/` (needs `model.onnx` + `model.onnx.data`), or set `embedModelPath` / `LOOM_MODEL_DIR`.

`embedBackend` defaults to `cpu` (CPU was ~2.2× faster than DML on the test machine); options: `off` / `cpu` / `dml`. Without the model or optional deps it automatically falls back to lexical retrieval.

---

## Configuration

Defaults live in `src/lib/config.js`; overrides may be written to `~/.dsh/memory/config.json`:

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | master switch |
| `autoInject` | `true` | inject【记忆】each turn |
| `injectMode` | `auto` | `auto` = expand hits directly; `on_demand` = gate then hint/direct |
| `directInject` | `false` | under on_demand, inject top-1 title + 300-char excerpt after gate (reload required); enabled in the author's local live config |
| `injectMaxItems` | `3` | max injected items |
| `embedBackend` | `cpu` | `off` / `cpu` / `dml` |
| `embedModelPath` | `''` | model directory |
| `observeOnCompaction` | `false` | automatic observation extraction (provider/model required) |
| `observeProvider` / `observeModel` | `''` | model for extraction / query rewrite / gate; never guessed |
| `observeReasoningEffort` | `''` | `off/low/medium/high/xhigh` |
| `sessionWriteCap` | `20` | per-session write cap |
| `rejudge` etc. | `false` | experimental read-time rejudge |

Env switches: `LOOM_CONTEXT_REWRITE=0` disables context query rewrite/fallback; `LOOM_SPARSE=1` enables the sparse channel; `LOOM_TRACE=1` debug trace.

---

## Usage

### 12 tools

`memory_remember` · `memory_capture` · `memory_capture_all` · `memory_update` · `memory_search` · `memory_inject` · `memory_threads` · `memory_projects` · `memory_read` · `memory_outline` · `memory_open` · `memory_forget`

`memory_search` / `memory_inject` only use the explicit `query`; they do **not** automatically include the current conversation. Put context keywords in the query.

### Context-aware auto-injection

In `agent/pre-step`:

1. Build a query from the latest 2 real dialogue messages.
2. If the current message looks like a short follow-up (≤40 chars or contains "it / this / continue / that…" etc.), the last up-to-4 messages (most recent 1600 chars) are given to the observe model to rewrite it into a standalone query.
3. If the rewrite fails, fallback = previous query text from this session + current message.
4. If the rewritten/fallback query retrieves nothing admitted, fall back to the original query.
5. On-demand gate; then hint or directInject. Raw-block hard budget is about 2 blocks / 900 chars — do not raise injection size without re-testing (K=5→8 scored worse).

### Commands

`/memory`, `stats`, `search <q>`, `capture [--all]`, `config [set k=v]`, `export|import`, `pin|forget`, `trust`, `doctor`, `conflicts [scan]`, `dream`, `summarize [n]`, `archived`, `restore <id>`, `restore --all`, `help`.

---

## Evaluation and quality

- Evaluation harness and reports: `eval/bench/`; design/reviews: `design/`.
- Recent direct-injection experiment ([EXPERIMENT-DIRECT-INJECTION-2026-12-27.md](design/EXPERIMENT-DIRECT-INJECTION-2026-12-27.md)): 15 real questions, no-memory / hint-only / direct, local qwen temp 0, blind judging: helpfulness **2.53 / 3.13 / 4.07**; direct vs hint paired **11/2/2**, order-consistent preference 14/15; fact-keyword coverage 20.6% / 50% / 89.4%. Limits: static HTTP with no tools, n=15, same-family judge, noisy historical 2-score labels.
- Earlier quality audit ([MEMORY-QUALITY-EVALUATION-2026-12-27.md](design/MEMORY-QUALITY-EVALUATION-2026-12-27.md)): 883 injections / 51 hints / 626 empty; offline p@2 30.4% after filters — gate/ranking still have room.

---

## Data and privacy

- Everything is under `~/.dsh/memory/`: `loom.db`, `sessions/`, `MEMORY-BOARD.html`, `backups/`, `models/`.
- `.gitignore` excludes session transcripts, `.zstd`, credentials, `MEMORY-BOARD.html`, and `scripts/*-result.json`.
- `redactSensitive` handles patterned credentials only; **never commit real databases, backups, transcripts or the board**. Audit tracked files/history before sharing. The public repo uses a clean snapshot without the private history.
- Uninstalling the plugin leaves `~/.dsh/memory/` in place; remove it manually to delete all data.

---

## Repository layout

```
src/lib/            plugin source (store, index, retrieve, lifecycle, assemble, embed, surface)
src/test/           54 test suites
src/offline/        offline extractors (not in dist)
dist/dsh-loom/      installable bundle (lib/client/package.json)
docs/               TECHNICAL.md
design/             design, review and experiment records
eval/bench/         evaluation harness and reports
scripts/            maintenance scripts
```

## Known limitations

- `activeSessionId` is still process-global: tool-path `source_session` can be wrong with concurrent agents (pre-step L0/self-echo uses a local sid now);
- ~511 active notes have no full human score; historical labels have selection bias;
- gate is still loose on broad requests; no live A/B yet;
- `restore --all` backfills vectors in the background (150/1045 after 60s), no completion wait; with `embedBackend=off` rows stay pending;
- partial sparse gaps are not auto-repaired (prevents a re-embedding loop); failed drain rows get one extra attempt;
- old `~/.dsh/memory/backups/` may contain sensitive original text; clean/rotate locally;
- semantic dedup is a one-off maintenance run, not continuous.

## Development

- No build step, no TypeScript; uses built-in `node:sqlite` (run with `--experimental-sqlite`).
- After editing `src/lib/**`, sync to `dist/dsh-loom/lib/**`; after `src/client.js`, copy to `dist/dsh-loom/client.js`.
- Tests: `cd src && node --experimental-sqlite test/run.mjs`.
- Before release: verify `src/lib` and `dist/dsh-loom/lib` hashes, run a sensitive-data audit, and push only a clean snapshot (never the private history with old boards/raw sessions).

## License

MIT
