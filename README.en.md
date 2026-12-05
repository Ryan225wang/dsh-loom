# dsh-loom

**Cross-session memory for DeepSeek Harness** — remembers facts, tracks knowledge updates,
reconstructs how something unfolded, and tells you when a conclusion's premise no longer holds.

`v1.1.0` · schema v18 · 42 test suites green · MIT · [中文](README.md)

---

## What it is

DSH natively ships **context compaction** only: it answers "does this turn still fit?".
It does not answer "what happened to that thing we decided last week?".

dsh-loom fills that gap with a **local, traceable, self-updating** memory store.

- All data stays on disk: `~/.dsh/memory/loom.db` (one SQLite file) plus append-only session files. **No network.**
- Every memory points back to the session line it came from.
- Conflicts are never overwritten; stale conclusions are never silently reused.

---

## Capabilities

| Capability | What it does | Tool |
|---|---|---|
| **Cross-session facts** | Explicit memories plus incremental extraction, with value scoring and lifecycle | `memory_remember` / `memory_search` |
| **Knowledge updates** | Conflicts never overwrite: old row becomes `superseded` with `valid_to`, new row takes over; history stays queryable | automatic on write |
| **Process threads** | Turns "how this one thing unfolded" into a unit: goal / time span / 3-8 nodes / outcome / open questions | `memory_threads` |
| **Project panorama** | Threads are grouped under projects via `part_of`, so you can ask "what am I juggling and where is each one?" | `memory_projects` |
| **Derivation staleness** | `derived_from` edges from conclusion to premise; when the premise is superseded, the conclusion is flagged **【needs review】** | automatic on inject |
| **Traceability** | Each memory carries its source session and line range; injected excerpts come from append-only files | `memory_read` / `memory_outline` / `memory_open` |
| **Recoverable eviction** | GC never hard-deletes on first hit: candidates are quarantined as `archived` and can be listed or restored | `/memory archived` · `/memory restore` |

### How it is actually used

Four real scenarios (content is this project's own development history — no personal data):

```
Q: Does the entity channel help?
A: No — entity anchoring scored -2.7; re-tested at equal context it was still -1.4
   with identical evidence coverage.

Q: Does that conclusion still hold?
A: ⚠ Needs review — its premise "entities are discriminative in the corpus"
   was superseded by "entity resolution measured zero gain" (2026-12-04)

Q: Walk me through how the retrieval unit evolved.
A: 12-02 three channels + RRF (blocks as units)
   12-03 session expansion: a block hit pulls its whole session, +7.2 non-adversarial
   12-04 cross-turn aggregation: merge same-topic turns, +6.1
   12-04 threads / projects / derivation chains: points → lines → web

Q: What do I still have unfinished?
A: 3 ongoing (retrieval evaluation, cross-turn aggregation, memory design),
   1 blocked (multi-session counting at 41.4%), plus 11 threads with open questions.
```



> The last answer is not a single retrieved block — **threads** are ordered by time and then synthesised.

---

## Deployment

### Prerequisites

| Item | Requirement |
|---|---|
| DSH | `>= 0.2.2-rc.1 < 0.2.3-0` (see `dsh.engines` in `package.json`) |
| OS | Windows / macOS / Linux (uses Node's built-in `node:sqlite` via the DSH runtime) |
| Disk | ~1 MB empty; ~5 MB per 1,000 memories |
| Network | **not required** (only if you want to download the embedding model) |

Hard dependencies: `@deepseek-ai/schemastery`, `sqlite-vec`.
`@huggingface/transformers`, `onnxruntime-node`, `sqlite-vec-windows-x64` are **optional** —
missing any of them the plugin still starts, only that capability is lost (see "Degradation").

---

### Option A — let an agent install it (recommended)

Hand this block **verbatim** to your DSH agent; it will install and verify by itself:

```text
Install the dsh-loom memory plugin into the current profile.

1. Confirm the plugin directory exists: <repo>/dist/dsh-loom
   (it must contain package.json, cordis.patch.yml and lib/index.js)

2. Install via the plugin_manager tool as a link (not from npm):
   plugin_manager({ "action": "install_bundle", "target": "link:<absolute repo path>/dist/dsh-loom" })

3. If the result says it is not enabled, or returns changed:false, run:
   plugin_manager({ "action": "set_bundle", "target": "dsh-loom", "enabled": true })
   If set_bundle returns changed:false, it did NOT reload the plugin. Instead:
   plugin_manager({ "action": "remove_bundle", "target": "dsh-loom" })
   then repeat step 2.

4. Verify:
   - plugin_manager({ "action": "list_plugins" }) must list dsh-loom (entry id: loom-memory)
   - Your tool list must now contain 9 tools: memory_search, memory_remember,
     memory_threads, memory_projects, memory_read, memory_update,
     memory_forget, memory_outline, memory_open

5. Smoke test — actually call the tools, do not just check they exist:
   memory_remember({ "category": "fact", "title": "install smoke", "text": "dsh-loom is installed and can write." })
   memory_search({ "query": "install smoke", "limit": 3 })
   Both must succeed and the second must find the row just written.

6. Report: which profile it went into, whether all 9 tools are present, whether the
   smoke test passed, and the DB path (default ~/.dsh/memory/loom.db).
   On failure paste the raw error — do not guess.
```

Three rules for the agent:

1. **`set_bundle` is not a reload.** `changed:false` means the plugin was not re-installed.
2. **A tool list alone is not a successful install** — do a write + read smoke test.
3. **The plugin needs a host reload**: after installing, the current session's tool list may
   be stale. Restart DSH or open a new session.

---

### Option B — install from the GUI

1. DSH → **Settings → Plugins**
2. Click **Install bundle** and pick the local folder `<repo>/dist/dsh-loom`
   (if it asks for a spec, use `link:<absolute path>/dist/dsh-loom`)
3. Make sure **dsh-loom** is enabled in the list
4. **Restart DSH** (or reload the window) so the tool list refreshes
5. In a chat: "Use memory_remember to store a test memory, then memory_search to find it"

> The plugin ships its own settings page. If the form does not render (a known issue with
> bundle-installed plugins on early DSH builds, where `form` is undefined), fall back to
> `/memory config`, or edit the plugin config under `~/.dsh/profiles/<profile>/`.

---

### Option C — build from source, then install

```bash
git clone https://github.com/GH_OWNER/dsh-loom.git
cd dsh-loom

# Never use --omit=optional: the vector channel would silently disappear.
npm install            # or pnpm install

# Sources live in src/; the installable artifact is dist/dsh-loom/
# If you changed src/lib/**, sync it:
cp -r src/lib/* dist/dsh-loom/lib/
cp src/lib/core.js dist/dsh-loom/lib/core.js   # depending on the change

# Run the test suites (39)
cd src && node test/run.mjs
```

Then install `dist/dsh-loom` using Option A or B.

---

### What happens on first run

1. Creates `~/.dsh/memory/`
2. Creates `loom.db` (SQLite, schema v14, auto-migrated)
3. Creates `sessions/YYYY-MM-DD-<sid>.md` — append-only source of truth
4. If an embedding backend is configured **and** the model exists → builds vector indexes;
   otherwise **silently degrades to lexical-only retrieval**

### Optional: enable vector retrieval (BGE-M3)

```bash
# Put the aapot/bge-m3-onnx export here (needs model.onnx + model.onnx.data)
~/.dsh/memory/models/bge-m3/
```

Or set `embedModelPath`, or the `LOOM_MODEL_DIR` environment variable.
Backend: `embedBackend: 'dml'` (DirectML on Windows) or `'cpu'`.

---

## Configuration

Twelve keys with defaults (see the plugin settings page or `/memory config`):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | master switch |
| `autoInject` | `true` | inject 【memory】 every turn |
| `injectMaxItems` | `3` | max injected items |
| `embedBackend` | `cpu` | `off` / `cpu` / `dml` (measured: cpu is 2.2x faster than dml here) |
| `embedModelPath` | `''` | model dir; empty means `~/.dsh/memory/models/bge-m3` |
| `sessionWriteCap` | `20` | max writes per session |
| `observeOnCompaction` | `false` | auto-extract observations during compaction |
| `observeProvider` | `''` | provider for extraction (**must be explicit — the plugin never guesses routing**) |
| `observeModel` | `''` | model for extraction |

**Suggested presets**

```jsonc
// cheapest: lexical only, no auto-extraction
{ "embedBackend": "off", "observeOnCompaction": false }

// full capability: vectors + auto-extraction on compaction
{ "embedBackend": "dml", "observeOnCompaction": true,
  "observeProvider": "<your provider>", "observeModel": "<your model>" }
```

> With `observeProvider` / `observeModel` empty, auto-extraction stays off by design.

---

## Usage

### The nine tools

| Tool | When the agent should call it |
|---|---|
| **`memory_search`** | the user mentions something from the past, a prior decision, or an existing preference |
| **`memory_remember`** | something worth keeping: a stable preference, a fact, a decision, a pitfall |
| **`memory_threads`** | "walk me through how X went / why we settled on Y" — retrieve a whole thread |
| **`memory_projects`** | "what am I juggling / where is each one / what's unfinished" |
| `memory_read` | full text, edges and version history of one memory |
| `memory_update` | the user corrects a stored memory |
| `memory_forget` | the user asks to forget, or the memory is obsolete |
| `memory_outline` / `memory_open` | browse session source by line (`memory_open` needs `from`/`to`) |

### Commands

```
/memory                # overview
/memory stats          # statistics
/memory search <q>     # search
/memory capture        # trigger one incremental extraction now
/memory config         # view / change config
/memory export|import  # dump / restore
/memory pin|forget <id>
/memory trust
/memory doctor           # health: is the vector channel working, how many rows are pending
/memory archived [n]     # list the quarantine area (staging before GC deletion)
/memory restore <id>     # restore one quarantined memory
/memory restore --all    # restore all of them
/memory help
```

### Typical flow

```text
You:  Remember: run migrate before deploying, or the schema version won't match.
      (agent calls memory_remember, category=fact)

Days later
You:  What should I watch out for when deploying?
      (agent calls memory_search, hits that memory)

You:  Walk me through the pitfalls from last time.
      (agent calls memory_threads, then narrates them in order)
```

---

## Evaluation

> Every number below comes from the scripts in `eval/bench/`, with **the same reader and the
> same scoring script**. The reader is a client-gateway `deepseek-v4.1-flash`, so these numbers
> are **not comparable to public leaderboards** (different reader tier → different ceiling).

### LoCoMo (1,986 questions, official F1 script)

| Arm | F1 | **non-adversarial F1** | context / q |
|---|---:|---:|---:|
| **dsh-loom (session expansion)** | **0.6104** | **0.5603** | 4,080 tok |
| full-context (ceiling) | 0.5800 | 0.6074 | 24,576 tok |
| dual unit 3 blocks + 5 facts (previous best) | 0.5682 | 0.4959 | 1,495 tok |

- **Non-adversarial reaches 92% of the ceiling while using 17% of the context.**
- Total F1 above the ceiling comes from a refusal policy, not from capability; quote the
  non-adversarial column only.

### LongMemEval S-tier (118 questions, ~498 KB per haystack)

| Arm | overall |
|---|---:|
| **dsh-loom** | **65.25%** |
| full-context | 78.81% |

By type: abstention **100%** · single-session-assistant **100%** · knowledge-update 82.4% ·
temporal 70.0% · single-user 60.0% · multi-session 41.4% · preference 14.3%

### Real engineering memory (12 functional cases)

**12/12**:

| Capability | Result |
|---|---|
| Single facts (router IP, public IP, pitfalls) | 4/4 |
| Knowledge updates (DDNS live, old conclusion superseded) | 2/2 |
| Process threads (narrate the home-server build) | 3/3 |
| Project panorama (what am I juggling) | 1/1 → 2/2 |
| Derivation staleness (premise changed → 【needs review】) | 1/1 |

### Two caveats about the metric

1. **Token-F1 understates real quality.** An LLM judge re-checked the 219 questions both arms
   missed: **52% were semantically correct** (temporal 64%, single-hop 62%).
   Real quality is roughly 5-7 points above F1.
2. **There is a noise floor.** Re-running the same input three times flips **23%** of the
   verdicts; the smallest resolvable difference is ≈ **4.5pp at n=199** and ≈ 1.5pp at n=1986.
   Every small-sample A/B must be repeated 3× and reported with its spread.

### Cost

| Item | Value |
|---|---:|
| One full LoCoMo evaluation (1,986 q) | ~20 min / **~7.4M tokens** |
| `memory_search` latency (p50) | **113 ms** |
| `memory_threads` (warm) | **101 ms** (cold first call ~45 s; a background warm-up now runs) |
| `memory_projects` | **4 ms** |

---

## Data and privacy

| Item | Location |
|---|---|
| Memory DB | `~/.dsh/memory/loom.db` |
| Session source | `~/.dsh/memory/sessions/*.md` (append-only) |
| Index page | `~/.dsh/memory/MEMORY.md` (derived, rebuildable) |
| Model (optional) | `~/.dsh/memory/models/bge-m3/` |

- **Fully local**; nothing is uploaded.
- Secrets are rejected before write (API keys, private keys, ID numbers, card numbers via Luhn).
- Memories evicted by GC first enter the **quarantine area** (`archived`): text and id untouched, restorable via `/memory restore`
- Every GC action is audited (`audit(event='gc')`) and backed up to JSONL first
- Full wipe: delete `~/.dsh/memory/` (run `/memory export` first if you want a backup).

---

## Uninstall

```
plugin_manager({ "action": "remove_bundle", "target": "dsh-loom" })
```

Or Settings → Plugins → dsh-loom → remove. The data directory is left untouched.

---

## Degradation (what happens when a dependency is missing)

| Missing | Effect |
|---|---|
| `sqlite-vec` or its native extension | vector channel off, **falls back to lexical retrieval** |
| `@huggingface/transformers` / `onnxruntime-node` | cannot compute embeddings locally, same fallback |
| BGE-M3 model files | same (stated at boot) |
| extraction provider/model not configured | auto-extraction off; explicit `memory_remember` still works |

**Known trap:** `npm install --omit=optional` makes the vector channel **silently vanish** —
always use `--omit=dev`.

---

## Known limitations

1. **Multi-session counting is weak** (LME 41.4%): giving the full history is *worse* (7%),
   so it is "cannot count", not "cannot see".
2. **Preferences are weak** (LME 14.3%, only 7 questions): the benchmark expects a statement of
   preference, while we answer with a concrete recommendation.
3. **The entity channel is off by default**: A/B measured -2.7 (negative); write-side linking is kept for later use.
4. **Early DSH builds**: bundle-installed plugins may expose no `form` in the settings page;
   use `/memory config` instead.

---

## Repository layout

```
src/lib/            plugin source
  store/            SQLite (schema v18, 17 migrations) · fields.js is the single field declaration
  index/            exact (FTS5 bigram) / dense / sparse / entity / chunk
  retrieve/         query · fuse (RRF) · expand · rank · admit · MMR
  lifecycle/        write pipeline · segmentation · strength · decay · threads · projects · derivation
  assemble/         budget ladder + pure rendering
  surface/          9 tools + /memory command
src/offline/        extractors used only by offline scripts (not shipped in dist)
src/test/           42 test suites
dist/dsh-loom/      installable artifact
scripts/            ops scripts (backfill / thread extraction / project grouping / latency / API push)
eval/bench/         evaluation harness and all 77 experiment reports
design/             design documents
FINAL-SUMMARY.md    full retrospective (results / what worked / what failed / simplification plan)
DASHBOARD-DESIGN.html  project dashboard
```

---

## Roadmap

**1.1 = first round of simplification done.**

- Removed what was declared but never wired: 3 dead config keys, 3 dead constants, 1 empty table,
  and 4 hand-written field whitelists collapsed into a single declaration
- Entity channel disabled by default (measured negative)
- GC now **quarantines before deleting**, with `/memory archived` and `/memory restore`
- The file layer no longer depends on a model: raw session text and chunks are written during the
  conversation even when extraction is not configured

Known leftovers are listed at the end of `design/SIMPLIFY-AUDIT.md` and `design/GC-QUARANTINE-AND-L0.md`.

---

## License

MIT