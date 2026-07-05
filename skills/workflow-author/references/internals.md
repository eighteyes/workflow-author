# Workflow DSL runtime internals

Reverse-engineered internals of the Claude Code Workflow DSL runtime — the engine behind `agent()`, `parallel()`, `pipeline()`, `phase()`, `log()`, and `budget` inside a workflow script.

Decoded from the compiled binary at `/Users/god/.local/share/claude/versions/2.1.187` (a ~216MB Bun-compiled Mach-O, read as text with `rg -a`). Every claim below was independently re-grepped from the binary by an adversarial verifier; corrections from that pass are folded in (the wrong/overstated original claims are NOT repeated here). Where something is an inference from code shape rather than a fully decoded definition, it is labeled.

> CAVEAT: the minified names (`B`, `G`, `z`, `Xit`, `LKa`, …) are **version-specific** and will churn between releases. The durable part is the **semantics** — barriers, caps, null-vs-throw channels, cache keying, budget pooling. Treat the symbols as a decoder ring for this build, not a stable API.

## Symbol map

The runtime lives in one factory closure, `LKa`, which returns the hooks object the VM script calls.

```
name    role
B       agent(prompt, opts)        — spawn one subagent
G       parallel(thunks)           — barrier fan-out
z       pipeline(items, ...stages) — per-item independent chains
J       log(...)                   — workflow log line
O       phase(title)               — progress grouping
D       resolvePhase
LKa     factory closure that builds + returns {agent:B,parallel:G,pipeline:z,log:J,phase:O,...}
Nxe     VM-hardening wrapper: null-prototype, delete .constructor/.prototype (NOT a scheduler)
Xit     counting semaphore (p-limit) — the ONLY real concurrency gate
mFp     concurrency cap fn: Math.min(16, Math.max(2, cpus-2))
fFp     per-run local-agent concurrency = mFp(os.cpus().length)
hFp     remote-agent concurrency = 50 (dead code in this build)
L       Xit(fFp, N) — live local-agent limiter instance
P       Xit(hFp, V) — remote limiter instance (never invoked)
T       Xit(1, f5e) — width-1 limiter serializing worktree creation
N       local agent runner (heavy body wrapped by L)
V       remote agent runner (unreachable — agent() blocks remote)
DKa     agent lifetime cap = 1000 (per run)
Aqn     per-call VM array item cap = 4096
EFp     default stallMs = 180000
HKa     stall-retry cap = 5
CFp     default StructuredOutput retry cap = 5
Rp      "StructuredOutput" (injected tool name)
OKa     class WorkflowBudgetExceededError
PKa     class WorkflowAgentCapError
u/d/p   VM bridge: settle / call / clone (rebound by bindVMAwait)
Iqn     materialize a VM array across the boundary (calls uKa for length)
uKa     length read + 4096 cap throw
wKa     journal cache key = chained sha256
pFp     opts canonicalizer for the cache key (5 fields only)
Yy      cumulative output-token accumulator over Bt.modelUsage
R()     budget gate (throws OKa)
E()     agent-count gate (throws PKa)
```

## The VM boundary

The script runs in a **`node:vm` sandboxed context** (`createContext` + `runInContext`) — a same-process V8 sandbox whose globals are only what the runtime injects. This draws a hard line between **orchestration** (the script body — cold, pure, sandboxed) and **execution** (what `agent()` subagents do — full tools, real I/O):

```
script body / cold pipeline stages → deterministic LOGIC: pure JS, sandboxed, zero tokens, replayable
agent() subagents                  → EXECUTION + judgment: full tools (Bash/Read/Write), tokens, real I/O
args                               → inject precomputed data / time / seed from outside the sandbox
```

- **Available in the body:** standard JS intrinsics (`Object`/`Array`/`JSON`/`Math`/`Promise`/`Map`/`Set`/`String`/`Number`…), the DSL hooks (`agent`/`parallel`/`pipeline`/`phase`/`log`/`workflow`), `args`, `budget`, and `console` — which is **wired to the `log()` hook** (`console: Yho((f)=>e.hooks.log(d+f))`), so `console.log` is your in-script debug print.
- **NOT available:** `require`, `process`, `fs`, `child_process` (exec/spawn), network/`fetch`, `import`, and `Date.now`/`Math.random`/zero-arg `new Date()` (stubbed to throw). You cannot run a shell command, read a file, hit a URL, or use randomness from the body.
- **Why the lockdown:** not only sandboxing — a cold script with side effects or a wall-clock read would break deterministic resume (the cache replays by re-deriving prompts; nondeterminism poisons the chained hash). For anything that must *run*, delegate to an `agent()`; for external data, pass it via `args`.

The hooks (`agent`/`parallel`/`pipeline`) marshal data across that boundary. Three primitives recur throughout, rebound by `bindVMAwait` to the host bridge (`settle`/`call`/`clone`) but keeping the same semantics:

- `u` = **settle** (`async(K)=>({v:await K})`) — awaits a value and wraps it `{v:…}`.
- `d` = **call** (`(K,...j)=>K(...j)`) — invokes a script-supplied function (a thunk or a stage) across the boundary.
- `p` = **clone** (`(K)=>IN(K)`, structuredClone-based) — copies a result back into the VM.

> The inner marshaling functions behind the rebind (`Hpt`/`lKa`) were not decoded, so "identical semantics across the boundary" is a reasonable inference, not byte-verified.

Arrays passed from the script are **materialized** with `Iqn` — a boundary-crossing *copy*. The script's array is a VM-side object/proxy, not a host array, so the host engine snapshots it into a real array before iterating: `Iqn(e)` returns `[]` for non-objects, reads length via `uKa` (which enforces the per-call item cap), then copies element-by-element, swallowing any per-element access error to `undefined` (a hostile getter can't crash the copy). This is *where* the **item cap `Aqn=4096`** fires — exceeding it **throws** (`array length N exceeds the maximum of 4096 supported across the workflow VM boundary`), it does not truncate; and it's why the cap applies to **both** the items array and the stages rest-array (both go through `Iqn`). `Nxe` wraps each returned hook to harden it (null prototype, deleted `.constructor`/`.prototype`); it adds no scheduling behavior.

**Decoded evidence**

1. `u=async(K)=>({v:await K}),d=(K,...j)=>K(...j),p=(K)=>IN(K)` then `bindVMAwait:(K)=>{u=K.settle,d=K.call,p=K.clone}` — the bridge primitives and their rebind.
2. `function Iqn(e){if(e===null||typeof e!=="object")return[];let t=uKa(e),n=[];for(let r=0;r<t;r++)try{n[r]=e[r]}catch{n[r]=void 0}return n}` — materialize: snapshot a VM array into a host array, per-element, error-tolerant.
3. `function uKa(e){...if(t>Aqn)throw iKa(`array length ${t} exceeds the maximum of ${Aqn} supported across the workflow VM boundary`);return t}` (`Aqn=4096`) — the item cap throws, inside `Iqn`.
4. `function Nxe(e){return Object.setPrototypeOf(e,null),delete e.constructor,delete e.prototype,e}` — VM hardening only.

## pipeline(items, ...stages) — runtime z

**How it works.** `pipeline` is `z=Nxe(async(K,...j)=>{...})`. It checks abort first (returns a forever-pending `new Promise(()=>{})` if the run is aborted), yields a tick (`await Kn(0)`), requires the first arg be an array, then materializes both the items (`X=Iqn(K)`) and the stages rest-array (`ee=Iqn(j)`) across the VM boundary. An empty items array returns `p([])` **early** — before stage validation and before the cap/budget gates run at all. Otherwise it runs the gates once (`E(),R()`) and requires every stage be a function.

Then each item gets its **own independent async chain**, all launched at once under a single `Promise.allSettled(X.map(...))`. **There is no stage barrier**: item A can be in stage 3 while item B is still in stage 1. The chain seeds `le=await u(re)` (the item wrapped as `{v:item}`) and loops the stages, calling each as `d(ce, le.v, re, ue)` — i.e. `stage(prevResult, originalItem, index)`. `originalItem` and `index` are constant down the whole chain; only `prevResult` threads through, and for stage 0 `prevResult === originalItem`.

If `le.v === null` the loop breaks — a stage that **returns** null silently drops the rest of that item's stages and yields a fulfilled `null` with **no log line**. If a stage **throws**, that slot becomes rejected: a `WorkflowBudgetExceededError` is counted and nulled, any other error is logged as `pipeline[index] failed: …` and nulled. `allSettled` isolates items, so one failure never sinks the batch. pipeline always resolves to a same-length, same-order array with `null` in failed/dropped/null-returned slots; it only *rejects* the whole call on a non-array first arg or the 4096 cap.

pipeline imposes **no concurrency limit of its own** — throttling exists only where a stage calls `agent()`, which routes through the shared `L=Xit(fFp,N)` limiter (the same instance `parallel` uses, within this run).

**Decoded evidence**

1. `z=Nxe(async(K,...j)=>{...if(!Array.isArray(K))throw TypeError("pipeline() expects an array as the first argument");let X=Iqn(K),ee=Iqn(j);if(X.length===0)return p([]);E(),R();for(let re of ee)if(typeof re!=="function")throw TypeError("pipeline() stages must be functions: pipeline(items, item => ..., result => ...)")` — entry/validation; empty short-circuits before gates.
2. `let te=await Promise.allSettled(X.map(async(re,ue)=>{let le=await u(re);for(let ce of ee){if(le.v===null)break;le=await u(d(ce,le.v,re,ue))}return le}))` — independent per-item chains, no stage barrier; null short-circuits the rest of one item.
3. `se=te.map((re,ue)=>{if(re.status==="fulfilled")return re.value.v;let{name:le,msg:ce}=X4t(re.reason);if(le==="WorkflowBudgetExceededError")return ne++,null;let Se=`pipeline[${ue}] failed: ${ce}`;return _.push(Se),n({...workflow_log...}),null})` — throw→null; budget counted, other errors logged.
4. `u=async(K)=>({v:await K}),d=(K,...j)=>K(...j),p=(K)=>IN(K)` — settle/call/clone; `d(ce,le.v,re,ue)` = `stage(prevResult, originalItem, index)`.
5. `if(I.abortController?.signal.aborted)return new Promise(()=>{})` — aborted run makes pipeline hang by design, not throw.

**Gotchas / author consequences**

- No stage barrier and no pipeline-level concurrency cap: all item-chains start immediately. The only throttle is the shared agent limiter, and only at `agent()` call sites. A pure-CPU/IO stage chain is effectively unbounded. If you need "all items finish stage K before any starts K+1," chain separate `parallel()` calls — pipeline will not give you that.
- A stage **returning** `null` silently terminates that item's remaining stages and yields `null` with no failure log — output-indistinguishable from a throw except the throw also logs `pipeline[index] failed`. Don't return `null` from a stage unless you mean "drop this item"; return a sentinel object if `null` is a legitimate value.
- A bare `agent(...)` stage that the user skips returns `null`, which then short-circuits the rest of that item's chain.
- Stage signature is exactly `(prevResult, originalItem, index)`. Stage 0's `prevResult` is the item itself.
- The 4096 cap **throws** (it does not truncate) and covers **both** the items array and the stage count (`Iqn` runs on both). It surfaces as a rejection of the whole `pipeline()` promise (in a later task, after `await Kn(0)`) **before** `allSettled` — no slots launch. For >4096 items, chunk the array yourself.
- pipeline always resolves to a same-length/order array with `null` for failed/dropped slots; it never rejects per-item. Null-check every result.
- The limiter `L` is **per-workflow-run** (defined once in `LKa`), shared by `agent`/`parallel`/`pipeline` within that run — not a process-global scheduler.

## parallel(thunks) — runtime G

**How it works.** `parallel` is `G=Nxe(async(K)=>{...})`. It is a **true barrier** on `Promise.allSettled` — it returns only after every thunk settles. The result array is index-aligned with the input. Order of checks (load-bearing): array-type check → `Iqn(K)` (the 4096 cap) → empty short-circuit (`p([])`) → `E(),R()` → per-element function-type check → `allSettled`. So the 4096 cap fires **before** the cap/budget gates and before the function-type check.

Each thunk is invoked eagerly via `u(d(ne))` = `settle(call(thunk))`. A `() => agent(...)` thunk hits the agent runtime `B`. Every rejected slot becomes `null`: budget errors are counted and nulled, all others are logged as `parallel[i] failed: …` and nulled. A single bad slot never rejects the whole call. Fulfilled slots return `ne.value.v` (the unwrapped result); the array is cloned back across the VM with `p`.

parallel does **not** bound concurrency itself — `j.map` fires all thunks at once. The cap lives inside the agent runner via `L=Xit(fFp,N)`, where `fFp = clamp(cpus-2, 2, 16)`. Passing 50 thunks does not run 50 agents; on a 4-core box only 2 run at a time.

**Decoded evidence**

1. `return{agent:B,parallel:G,pipeline:z,log:J,phase:O,...}` — confirms `parallel === G`.
2. `let X=await Promise.allSettled(j.map((ne)=>u(d(ne))))` — barrier on allSettled (never `Promise.all`); eager firing.
3. `let j=Iqn(K);if(j.length===0)return p([]);E(),R();for(let ne of j)if(typeof ne!=="function")throw TypeError("parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)")` — cap → empty → gates → function check, all before allSettled.
4. `if(ne.status==="fulfilled")return ne.value.v;let{name:re,msg:ue}=X4t(ne.reason);if(re==="WorkflowBudgetExceededError")return ee++,null;let le=`parallel[${se}] failed: ${ue}`;return _.push(le),n({...}),null` — per-slot rejection → null.
5. `if(ee>0)_.push(`parallel: ${ee} ${Sn(ee,"slot")} dropped — token budget exceeded`)` — budget-dropped slots summarized after the map.

**Gotchas / author consequences**

- parallel ALWAYS resolves to an index-aligned array; a failed/stalled/errored/skipped agent yields `null` at that position, not an exception. You **cannot** `try/catch` around `parallel()` to catch one slot's failure — null-check elements (or read the side-channel failures via the hooks).
- It is a **full barrier** — it waits for the slowest thunk. One agent burning its full stall timeout plus retries holds up the whole return even if every other slot finished instantly.
- Thunks fire eagerly; throttling is only the `Xit(fFp)` semaphore inside `agent()`. Side effects in a thunk **before** its `agent()` call are not throttled.
- Pass FUNCTIONS, not promises: `parallel([agent(...), ...])` throws the "Wrap each call: () => agent(...)" TypeError. Must be `parallel([() => agent(...), ...])`.
- The cap/budget gates `E(),R()` run once at entry (and can reject the whole call there), but they are **also re-checked inside every agent**. Mid-batch, a per-agent budget throw degrades to a counted `null`; a per-agent agent-cap throw (`WorkflowAgentCapError`, a *different* name than the budget error) falls to the else branch and becomes a logged `parallel[i] failed:` null — not a whole-call rejection. "Checked once" is wrong; entry checks reject the whole call, per-agent re-checks degrade to nulls.
- Hard ceiling: >4096 thunks throws and launches nothing — never a silent truncation to the first 4096.
- `isolation:'remote'` is disabled in this build, so the `hFp=50` remote semaphore is irrelevant; only the local `fFp` limiter is live.

## agent(prompt, opts) — runtime B

**How it works.** `agent` is `B=Nxe(async(K,j)=>{...})` (K=prompt, j=opts), built in factory `LKa`. Flow:

1. **Opts ingest.** `opts` arrives from the sandboxed VM and is deep-cloned via `J4t` (strips functions, guards proxies/cycles via WeakMap). `schema` is special-cased *before* the clone: pulled with `getOwnPropertyDescriptor(j,"schema")` (only when `'value' in descriptor` — a getter-defined schema is missed), itself deep-cloned, and re-attached to the clone. So the schema you pass is a **copy**, memoized in a WeakMap keyed by the original — do not rely on identity or post-call mutation.
2. **Guards + lifetime increment.** `try{E(),R()}catch(Te){throw await Kn(0),Te}` then `let ne=++c`. Every `agent()` call increments the lifetime counter `c` by exactly 1; internal stall/throttle retries do NOT.
3. **Derive opts.** label = `opts.label` or the **normalized** prompt's first 60 chars (`kqn(K).slice(0,60).replace(/\s+/g," ").trim()`), not the raw prompt; phase = `opts.phase` or current phase; stallMs = `opts.stallMs` or `EFp=180000`.
4. **Remote gate.** `isolation:'remote'` throws "not available in this build" before dispatch.
5. **Dispatch** through `L=Xit(fFp,N)`.

Inside runner `N`: a `schema` is compiled to a `StructuredOutput` tool via `Frt` (memoized Ajv compile `zPd`); an invalid schema throws a `TypeError` — but **not synchronously**: `Frt` runs inside `N`, which executes only after the `L` limiter admits the slot, so `agent()` returns a promise that *rejects asynchronously*. The subagent gets the tool plus a system prompt commanding exactly one call; validation is at the **tool layer** (Ajv validator inside `call()`), so a mismatch becomes an `is_error` tool_result and the model retries in-conversation up to `MAX_STRUCTURED_OUTPUT_RETRIES` (default `CFp=5`). Once a valid output exists and the model over-calls the tool, the turn is force-aborted as "stalled" and treated as success.

`effort` is normalized by `IF` against `["low","medium","high","xhigh","max"]` (so `"max"` is valid) or an **integer** (non-integer numerics → undefined → inherits session effort). `model` defaults to the main-loop model. `isolation:'worktree'` creates a git worktree (serialized through the width-1 limiter `T`), appends a note to the prompt, and cleans up in `finally`.

**Return.** With schema: returns the validated object (`p(Be.structured)`), or **throws** "completed without calling StructuredOutput" if the subagent never produced one. Without schema: returns the final assistant text verbatim (`Be.text`). **Null** in exactly two cases: user-skip (`Be.skipped`) and terminal API error after the retry ladder (`Be.apiError`). With-schema-but-never-produced is a throw, not a null — a distinct failure channel.

**Decoded evidence**

1. `try{E(),R()}catch(Te){throw await Kn(0),Te}let ne=++c` — guards run before spawn; `++c` is the one-per-call lifetime increment.
2. `if(te?.isolation==="remote")throw Error("agent({isolation:'remote'}) is not available in this build")` — remote hard-blocked at the agent layer.
3. `return await _e(await L(ne,se,re,ue,le,ce,te,me,de,X))` — spawn goes through the shared `L=Xit(fFp,N)` limiter.
4. `if(se?.schema){let Be=Frt(se.schema);if("error"in Be)throw TypeError(`agent({schema}) received an invalid JSON Schema: ${Be.error}`);Se=Be.tool}` — schema → tool inside the runner (async rejection, not call-time throw).
5. `{...zVr,inputJSONSchema:e,async call(o){if(!r(o)){...throw new Ta(`Output does not match required schema: ${i}`,...)}return{data:"Structured output provided successfully",structured_output:o,endsTurn:!0}}}` — tool-layer Ajv validation; a mismatch is an `is_error` tool_result the model retries on, not an agent() failure.
6. `cr=Ne.MAX_STRUCTURED_OUTPUT_RETRIES??CFp;...if(...Cn>=cr&&Gt===void 0)throw new Ta(`agent({schema}): StructuredOutput retry cap (${cr}) exceeded ...`)` — failed structured calls counted in `Cn`; exceeding the cap (`CFp=5`) throws.
7. `ie=ce??(Se?bFp:Zho)` with `Zho` (no schema, "return text verbatim" prompt) and `bFp` ("MUST call the StructuredOutput tool exactly once") — the two default workflow-subagent definitions selected by schema presence.
8. `if(Se){if(Be.structured===void 0)throw Error("agent({schema}): subagent completed without calling StructuredOutput (after in-conversation nudge)");return p(Be.structured)}return Be.text` — schema returns object (or throws); no-schema returns text.
9. `if(Be.skipped)return null;...if(Be.apiError){...return ...,null}` — the two null channels.

**Gotchas / author consequences**

- `agent()` returns `null` on user-skip OR terminal API error after retries — guard collected results with `.filter(Boolean)`.
- With a schema, a subagent that never emits valid structured output **throws** — it does not return null. Invalid schema also throws (a `TypeError`, asynchronously). Wrap schema agents in `try/catch` if a missing result should be tolerated.
- `isolation:'remote'` is hard-blocked; only `'worktree'` works (and worktree creation is serialized, width 1, so worktree agents bottleneck on setup).
- Each `agent()` counts exactly 1 toward the `DKa=1000` lifetime cap regardless of internal retries. A loop driven by `budget.remaining()` with no budget set (→ Infinity) spins to this cap and throws `WorkflowAgentCapError`.
- `effort` accepts only `'low'|'medium'|'high'|'xhigh'|'max'` or an **integer**; anything else (including non-integer numbers like `1.5`) → undefined → inherits session effort.
- **Model selection is inherit-or-override — there is no auto-router.** The whole rule is `model: te?.model ?? I.options.mainLoopModel`: an `agent()` uses `opts.model` if set, else the resolved **session model** (`mainLoopModel`). No `opts.model` → it runs as whatever you launched Claude Code as (e.g. all reverse-engineering agents ran `claude-opus-4-8` because the session was Opus). `opts.model` is one of `'sonnet'|'opus'|'haiku'|'fable'` (resolved to a concrete id downstream: `opus`→`claude-opus-4-8`, `haiku`→`claude-haiku-4-5`, `sonnet`→`claude-sonnet-4-6`, `fable`→`claude-fable-5`). The engine never picks a tier by task difficulty — you choose per call (cheap mechanical stages → `'haiku'`; session model otherwise). **`meta.phases[].model` is display metadata only** — it labels the phase in `/workflows`; it does NOT select the model. The selector is `opts.model` on the `agent()` call.
- Undocumented `opts.stallMs` (default 180000ms); persistent stalls retry up to `HKa=5` then throw (not null).
- Schema validation is at the tool layer with automatic in-conversation retries (cap `CFp=5` failed calls) — authors get a validated object back, no `JSON.parse`/fence-stripping. A model that keeps re-calling the tool after a valid output is force-aborted as "stalled" and still resolves cleanly.
- `agentType` resolves from the same registry as the Agent tool and is subject to the `ls(agentType)` permission rule; a denied or unknown type throws with the available-agents list.
- Identical prompt + the 5 cache-relevant opts replays from the journal on resume (see below) — keep agent bodies idempotent.

## The scheduler — Xit semaphores + caps

**How it works.** There is no exotic scheduler. Concurrency is enforced by `Xit`, a **FIFO counting semaphore** (p-limit). `Xit(e,t)` admits up to `e` concurrent calls of `t`: acquire resolves immediately while `n<e` (incrementing `n`), otherwise the resolver is pushed onto FIFO queue `r`; release hands the slot **directly** to the next queued waiter (`r.shift()()`) or decrements `n` if none wait. No probing, no polling, no spin, no dynamic re-sampling.

The `LKa` closure builds **three** semaphore instances:

- `T = Xit(1, f5e)` — width 1, serializes git worktree creation.
- `L = Xit(fFp, N)` — gates **local** agents. `fFp = mFp(os.cpus().length)`, `mFp(e) = Math.min(16, Math.max(2, e-2))`, i.e. **clamp(cpus-2, 2, 16)**. `cpus().length` is read **once** at module load. This is the only live agent gate; `agent`/`parallel`/`pipeline` all share it within a run.
- `P = Xit(hFp, V)` — gates **remote** agents at `hFp=50`. **Dead code** in this build: `P` is defined but never invoked (the agent hook throws on `isolation:'remote'`).

**Decoded evidence**

1. `function Xit(e,t){let n=0,r=[];function o(){if(n<e)return n++,Promise.resolve();return new Promise((i)=>r.push(i))}function s(){let i=r.shift();if(i)i();else n--}return async(...i)=>{await o();try{return await t(...i)}finally{s()}}}` — FIFO counting semaphore with direct slot hand-off, released in `finally`.
2. `function mFp(e){return Math.min(16,Math.max(2,e-2))}` / `fFp=mFp(IKa.cpus().length)` (`IKa=require("os")`) — local cap = clamp(cpus-2, 2, 16).
3. `L=Xit(fFp,N),P=Xit(hFp,V)` and `T=Xit(1,f5e)` — the three instances (local, remote-dead, worktree-serializer).

**Gotchas / author consequences**

- The `2..16` cap is the **local-agent** cap specifically, not a single global concurrency number — there are three semaphores with widths 1 / fFp / 50.
- On release with a pending waiter, `n` is NOT decremented (the slot is transferred), so the active count stays pinned at the cap under backpressure — correct semaphore behavior, and why a long batch keeps exactly `fFp` agents busy.
- cpu count is sampled once at load; it does not adapt to machine load mid-run.
- Remote concurrency (50) is unreachable; don't design around it.

## journal + resume + cache

**How it works.** The Workflow tool's runId is `wf_` + the first 12 chars of `crypto.randomUUID()` (so a hyphen can appear, matching `/^wf_[a-z0-9-]{6,}$/`). Resuming reuses the same id, which re-derives the same on-disk directory and replays the prior journal. Resume is **same-session only** — every path is under the session id. You must **stop** a running workflow before resuming it (errorCode:3); resume also purges the prior *stopped* `local_workflow` task-registry entry for that runId.

Three distinct on-disk artifacts (do not conflate):

1. **Run snapshot** `<projDir>/<session>/workflows/<runId>.json` — status/result/agentCount/logs/tokens, written host-side with real `new Date()`, read by the `/workflows` list.
2. **Resume journal** `<projDir>/<session>/subagents/workflows/<runId>/journal.jsonl` — a single append-only file. This is what drives cache/resume.
3. **Per-subagent transcripts** `…/subagents/workflows/<runId>/agent-<agentId>.jsonl` — full conversation logs, one per spawned subagent. These are NOT the resume journal — don't treat a transcript as the resume source of truth.

Per **live** `agent()` call, the journal gets two line types: a `started` record (when the subagent gets its agentId) and a `result` record (the return value) on completion. Cached/replayed calls write nothing. On load, lines fold into `{results: Map<key,result>, started: Map<key,[started]>}`.

**Cache keying** is a **chained sha256**: `wKa(prompt, opts, prevHash) = "v2:" + sha256(prevHash \0 prompt \0 normalizedOpts)`. The running hash `m` starts `""` and is reassigned to each new key, so every call's key folds in the entire prefix of prior calls. Opts are canonicalized by `pFp`, which picks **only** `["schema","model","effort","isolation","agentType"]` (recursively key-sorted, functions/`__proto__` dropped) — `label`, `phase`, and `stallMs` do **not** affect the key. On a hit, the cloned result is returned instantly (no subagent, no tokens, `cached:true` progress event); the first miss sets a diverge flag `f=true` permanently, so no later call can hit. Net: the **longest unchanged prefix replays; the first edited/inserted call onward runs live**. A `started`-without-`result` (agent killed mid-flight) is not a hit — it re-runs and fires `tengu_workflow_journal_started_hit_respawn`.

**Determinism blocking** (because nondeterministic clock/RNG would change prompts between the original run and the replay, breaking the chained-hash match). Two layers: (a) a static AST pre-check `fKa` that flags literal `Date.now`, `Math.random`, and zero-arg `new Date()` — but **only for inline `script`** (named/scriptPath workflows skip it), and only literal/non-computed access; (b) a runtime stub installed into the VM: `Math.random` throws, `Date.now()` throws, bare `Date()` and zero-arg `new Date()` throw, while `new Date(ms)`/`new Date(str)`/`Date.parse`/`Date.UTC` still work, and the real `Date` is frozen with its `.constructor` backdoor closed. Inject time/seed via the `args` global, or stamp results after the workflow returns.

**Decoded evidence**

1. `u=e.resumeFromRunId??`wf_${T7a.randomUUID().slice(0,12)}`` — runId derivation; resume reuses the passed id.
2. `this.path=$qn.join(Bte(e),"journal.jsonl")` with `Bte(e)=join(t,It(),"subagents","workflows",e)` — single journal file, under the session id `It()` (hence same-session).
3. `function wKa(e,t,n){let r=vKa.createHash("sha256").update(n).update("\x00").update(e).update("\x00").update(pFp(t)).digest("hex");return `${dFp}:${r}`}` (`dFp="v2"`) — chained cache key.
4. `if(a){ie=wKa(se,te,m),m=ie;let Te=f?void 0:l?.results.get(ie);if(Te!==void 0)return n({...cached:!0...}),p(Te.result);f=!0;` — running hash, prefix replay, diverge flag on first miss.
5. `Math.random=function random(){throw new Error(RANDOM_ERR)}` and the `ShimDate` that throws on zero-arg `new Date()` but allows `Reflect.construct(RealDate,a,new.target)` — runtime determinism stub.

**Gotchas / author consequences**

- Editing/reordering any `agent()` call invalidates that call's cache **and every call after it** (chained hash + diverge flag → strict prefix replay). Put expensive/stable work early, experimental work late.
- Only prompt + `{schema, model, effort, isolation, agentType}` determine cache identity. Changing only `label`/`phase`/`stallMs` reuses the stale cached result. For N distinct samples, vary the **prompt** (with the index), not just the label.
- The resume journal is one `journal.jsonl` (started+result lines); the `agent-<id>.jsonl` files beside it are transcripts. The run summary is a third file, `<runId>.json`.
- Resume is same-session only and requires the prior run to be stopped first.
- Never call `Date.now()`, zero-arg `new Date()`, bare `Date()`, or `Math.random()` in a script — they throw at runtime, and inline scripts are rejected pre-launch (errorCode:4). `new Date(ms)`, `Date.parse`, `Date.UTC` are fine on values you control. Pass current time/seed via `args` (structured-marshalled into the VM — *not* a JSON-encoded string).
- The static pre-check only covers inline `script` and only literal access; aliased/computed access is caught only by the runtime stubs.
- The cache prefix is `"v2:"` — a future bump silently invalidates all existing journals (old runs re-execute from scratch).

## budget.total / spent() / remaining()

**How it works.** All token usage funnels into one **shared, turn-scoped** pool. The single recorder `Gsr` writes per-model usage into the global `Bt.modelUsage` map (main loop and every workflow agent, local and remote, write through it). `Yy()` sums the `outputTokens` field across all model entries — **output tokens only**; input, cache-read, and cache-creation tokens are tracked by sibling functions and do **not** count.

> The accumulator `Yy()` is `CKe(Object.values(Bt.modelUsage),"outputTokens")` where `CKe=wRc` and `wRc(e,t)=e&&e.length?Iqo(e,U9(t,2)):0`. This has the shape of **lodash `sumBy`** over the `outputTokens` field — that label is an **inference from code shape**; `Iqo`'s body was not independently decoded. The behavioral conclusion (sum of output tokens across the pool) is confirmed by `wRc`'s structure and the string field argument.

A turn directive (the user's "+500k") is installed by snapshotting the cumulative output count as a baseline and storing the target. Per workflow run, the internal budget object is `y={total: target, getTurnSpent:()=>Yy()-baseline}`, so `getTurnSpent()` = output tokens spent **this turn** across the main loop AND all workflow/child-workflow agents. The script-facing `budget` is a frozen object reading the same numbers: `total` = target or `null` when unset; `spent()` = `getTurnSpent()`; `remaining()` = `Infinity` when total is null-ish, else `max(0, total - spent())`.

The **hard ceiling** is `R()`: once `getTurnSpent() >= total`, it throws `WorkflowBudgetExceededError`. It is checked on every spawn path. The agent-count cap `E()` (throws `WorkflowAgentCapError` at `DKa=1000`) is checked on **fewer** paths — see the gotchas.

**Decoded evidence**

1. `function Yy(){return CKe(Object.values(Bt.modelUsage),"outputTokens")}` — shared cumulative output-token accumulator (sum-by-shape; see note above).
2. `let T=Yy()-nSt(),y={total:rSt(),getTurnSpent:()=>Yy()-T}` — internal budget; `T` resolves to the turn baseline, so `getTurnSpent()` is shared turn output spend.
3. `Object.freeze({__proto__:null,total:a?.total??null,spent:MY(()=>a?.getTurnSpent()??0),remaining:MY(()=>a?.total==null?1/0:Math.max(0,a.total-a.getTurnSpent()))})` — script-facing budget; `remaining()` returns Infinity when `total == null` (null-ish).
4. `function R(){if(i?.total==null||i.total<=0)return;let K=i.getTurnSpent();if(K<i.total)return;...throw new OKa(K,i.total)}` — hard ceiling; no-op when total null-ish or `<=0`.
5. `function E(){if(c<DKa)return;...throw new PKa}` (`DKa=1000`) — agent-count cap.

**Gotchas / author consequences**

- `budget.spent()` is **output tokens only**. A 500k budget is 500k output tokens, not total tokens.
- The pool is **shared and turn-scoped**: `spent()` includes the main loop's own output this turn plus every workflow and child-workflow agent. Child workflows share the parent's `budget` by reference — there is no per-child sub-budget.
- `remaining()` returns Infinity when `total` is **null-ish** — the guard is `a?.total == null` (loose equality + optional chaining), so it fires for `null`, `undefined`, OR no budget object at all (not strictly identity-null). `null` is the canonical unset value. A `while(budget.remaining() > N)` loop with no target never falls — it slams into the `DKa=1000` cap and throws `WorkflowAgentCapError`. Always guard with `budget.total && …`.
- `E()` (the 1000-agent count cap) is checked **only** in the agent hook `B`, in `parallel` (`G`), and in `pipeline` (`z`) — **not** in the local runner `N` or remote runner `V`. The counter `c` is incremented solely in `B` (`++c`); `N`/`V` run downstream after the count is taken and re-check only `R()` (budget) defensively (the call may have waited in the `fFp` queue while budget drained).
- The ceiling is checked at spawn time, not mid-agent. An agent already past `R()` runs to completion and its tokens still accumulate, so `spent()` can **overshoot** `total`; `remaining()` floors at 0 via `max(0,…)`. Never write logic depending on `remaining()` hitting exactly 0 or on `spent() <= total` holding strictly.
- Exhaustion is **silent inside `parallel`/`pipeline`** (dropped slots → `null` + one "N slot(s) dropped — token budget exceeded" log line) but **throws loudly** at a bare top-level `await agent(...)`. Same exhaustion, different surface by call site.
- Asymmetry around zero: `remaining()` treats only null-ish as unbounded, but `R()` also no-ops when `total <= 0`. A literal `total` of `0` would make `remaining()` report 0 (looks exhausted) while `R()` never throws. In practice unset is `null`, so this is an edge case — don't assume 0 means unbounded.

## Authoring patterns: state, conditionals, iteration

Applied patterns derived from the mechanics above — the questions that come up the moment you start writing pipelines.

### The accumulator shape

`pipeline` is an **accumulator threaded through a fixed list of stages**, run concurrently across items. De-minified (faithful to `z`):

```
const pipeline = async (items, ...stages) => {
  await tick()                                    // await Kn(0)
  if (!Array.isArray(items)) throw TypeError("pipeline() expects an array as the first argument")
  const X  = materialize(items)                   // Iqn — 4096 cap, throws
  const ST = materialize(stages)                  // stages is a rest-array — same 4096 cap
  if (X.length === 0) return clone([])
  checkAgentCap(); checkBudget()                  // E(), R() — once, up front
  for (const s of ST) if (typeof s !== "function") throw TypeError("pipeline() stages must be functions: ...")

  const settled = await Promise.allSettled(
    X.map(async (item, index) => {
      let acc = { v: item }                        // ← accumulator SEEDS as the item
      for (const stage of ST) {
        if (acc.v === null) break                  // null short-circuits the rest of THIS chain
        acc = { v: await stage(acc.v, item, index) } // ← acc.v threads forward; (prev, item, index)
      }
      return acc
    })
  )
  return settled.map((r, index) =>
    r.status === "fulfilled" ? r.value.v : (logIfNotBudget(r, index), null))
}
```

The accumulator is `acc.v` (minified `le.v`): it starts as the item and is reassigned to each stage's return. The original `item` and `index` ride alongside as constants. The `for` loop runs **exactly `stages.length` times** — so pipeline is **bounded, not iterative**: there is no condition that loops it. Reaching for `pipeline` to mean "repeat until done" is a category error (see *Iteration layers* below).

### Passing state across stages

A stage receives only `(prevResult, originalItem, index)` — stage 3 sees what **stage 2 returned**, not what stage 1 returned. Three channels carry a stage-1 condition to stage 3:

1. **Thread it through the return value** (in-the-grain). Make stages return an accumulator object; *every* intermediate stage must spread it forward:
```
await pipeline(items,
  (item)  => ({ item, cond: computeCondition(item) }),   // stage 1 SETS
  (s)     => ({ ...s, extra: doWork(s.item) }),           // stage 2 MUST spread s forward
  (s)     => s.cond ? finalize(s) : skip(s))              // stage 3 CHECKS
```
The channel is only as wide as the narrowest stage's return — a bare return mid-chain drops everything upstream. And never collapse "condition false" into a `null` *return* — that triggers the `if(acc.v===null)break` early-drop. Carry it as a field.

2. **The original item** is handed to every stage as arg 2 — item-derivable conditions need no threading: `(prev, item, index) => item.flag ? a(prev) : b(prev)`.

3. **Closure state** (out-of-band / per-item). Stages close over the script scope, so declare state in the body — this is exactly deep-research's `seen` Map + `fetchSlots`:
```
const conds = new Map()
await pipeline(items,
  (item, _i, index) => { conds.set(index, computeCondition(item)); return work1(item) },
  (prev)            => work2(prev),
  (prev, _i, index) => conds.get(index) ? finalize(prev) : skip(prev))
```
**Key it by `index`.** Because there's no barrier and all item-chains run concurrently (interleaved on the event loop), item B's stage 1 can run before item A's stage 3. Per-item state keyed by index is safe; a shared scalar races (this is the source of deep-research's order-dependent dedup).

### Conditional pipelines

No conditional operator exists in the DSL — it's plain JS, and the question is *where* the `if` lives.

**Per-item → inside a stage** (every stage runs for every item; the stage decides):
```
(prev, item) => item.kind === 'a' ? handleA(prev) : handleB(prev)   // branch the work
(prev)       => prev.needsEnrich ? enrich(prev) : prev              // skip = pass prev through unchanged
(prev)       => prev.score >= T ? prev : null                        // DROP item (early-exits chain; .filter(Boolean) after)
(prev)       => prev.heavy ? parallel(prev.parts.map(p => () => agent(...))) : prev   // conditional sub-fanout
```

**Whole-run → around the call** (`stages` is a rest param, so compute it):
```
const stages = mode === 'deep' ? [scope, find, verify, synth] : [scope, find]
if (items.length) out = await pipeline(items, ...stages)            // choose stage list + guard the call
```
The computed stage array is materialized through the same 4096 cap, and every element **must be a function** — no `null`/`false` slots (TypeError).

**What it can't do:** one `pipeline()` call uses **one fixed stage list for all items** — item X can't traverse a different *sequence* than item Y in the same call. For genuinely divergent pipelines, route inside a stage to different sub-functions, or partition and run two:
```
const [fast, slow] = partition(items, isFast)
await Promise.all([ pipeline(fast, ...fastStages), pipeline(slow, ...slowStages) ])
```

### Iteration layers — pipeline vs `while` vs `/goal`

Three *different* kinds of "iterative," stacked — they compose as layers, they don't merge:

```
/goal      ── outer while-until-(NL)-condition; re-invokes the AGENT each turn   (harness layer)
  └─ Workflow()  ── bounded; runs to completion, returns once                    (orchestration layer)
       ├─ pipeline()  ── fixed accumulator chain over a known list               (primitive layer)
       └─ while(...)   ── ← loop-until-X lives HERE, not in pipeline             (script control flow)
```

- **pipeline** = fixed-length accumulator chain over a known list. Bounded. Never loops on a condition.
- **`while` in the script body** = the actual loop-until-X primitive *inside* a workflow: loop-until-count (`while (found.length < 10)`), loop-until-budget (`while (budget.total && budget.remaining() > 50_000)`), loop-until-dry (dry-round counter). This is what people reach for `pipeline` expecting — and don't get.
- **`/goal`** = iteration of *the main loop itself*. It installs a session-scoped **Stop hook** bound to a natural-language condition; each time the agent tries to end its turn the hook checks the condition and, if unmet, blocks the stop and re-invokes — auto-clearing when satisfied. Effectively `while (!conditionHolds("...goal...")) { runAgentTurn() }`, unbounded and NL-gated, operating across turns.

Composition for "iterative work toward a goal": `/goal` keeps re-invoking the agent; each turn the agent launches or advances a **bounded** workflow; if a single workflow needs to loop, it uses a `while` (until-dry/budget/count) — never pipeline.

> CAVEAT: `pipeline`/`while` are decoded from the binary. `/goal`'s mechanism here is from the **harness Stop-hook contract** (the runtime's stated behavior when a goal is set), not from decoding its source — accurate as behavior, not byte-verified.

### Fan-in & evaluation (judging)

**Fan-in is a barrier + a reduce — there is no `fanIn()` primitive.** Convergence happens at one of three points, then you reduce:

1. **`parallel()` as the gather** — its `allSettled` barrier returns an index-aligned array; reduce in JS:
```
const all = (await parallel(thunks)).filter(Boolean)
const merged = dedupe(all.flatMap(r => r.items))
```
2. **A `pipeline()`'s terminal return is also a barrier** (resolves only when every item settles), so collecting it is a cross-item fan-in: `const rows = (await pipeline(items, a, b)).filter(Boolean)`. You **cannot** fan-in between an item's stages (no inter-item barrier mid-pipeline) — only at a `parallel()` barrier or the pipeline's final return.
3. **Agent synthesis** — the fan-in is itself an LLM merge (deep-research's Synthesize, code-review's report): `agent("Merge dupes, group, rank:\n"+block, {schema: REPORT})`.

Rule of thumb: **mechanical convergence (dedup/count/rank) → reduce in code; semantic convergence (merge "these two say the same thing") → a synthesis agent.**

**Judging is a fan-out of verdicts + a fan-in that aggregates them.** A judge is `agent()` + a verdict schema, run as independent parallel siblings. Canonical adversarial form (deep-research's), with the load-bearing quorum logic:
```
const VOTES = 3, KILL = 2
const judged = await parallel(candidates.map(c => () =>
  parallel(Array.from({length: VOTES}, (_, v) => () =>          // fan-out: N skeptics
    agent(`Voter ${v+1}/${VOTES}. Try to REFUTE: "${c.claim}". Default refuted=true if uncertain.`,
          {schema: VERDICT, label: `v${v}:${c.id}`})))
  .then(votes => {                                               // fan-in: aggregate
    const valid = votes.filter(Boolean)                         // null = ABSTAIN
    const refuted = valid.filter(v => v.refuted).length
    return {...c, survives: valid.length >= KILL && refuted < KILL}   // quorum AND not killed
  })))
const confirmed = judged.filter(c => c.survives)
```

Two non-obvious points:
- **Abstention quorum.** A `null` vote is an abstain, not a pass. Require `valid.length >= KILL` — without it, all-abstain → `refuted=0` → a false survive (the exact bug deep-research's comments call out).
- **Independence is structural.** Each judge is a fresh `agent()` subagent with no shared context, and they are **parallel siblings** — no judge sees another's verdict. Sequential judging herds; keep them concurrent.

Variant selection:

```
shape           when                          aggregate
redundant vote  reduce noise on one question  majority / threshold (2-of-3)
diverse-lens    catch different failure modes each judge a distinct lens, then OR/AND
scored panel    rank N options                median of numeric scores, take top
meta-judge      nuanced / non-countable       feed all verdicts to one synthesis agent
```

Judge gotchas: use an **odd** voter count (or define tie-breaking); default judges to skeptical (rubber-stamping is the failure mode); use **median not mean** for scores (one outlier can't swing it); for real diversity vary the **prompt/lens**, not the `label` (label changes nothing and isn't in the resume cache key).

### Conversation between agents (blackboard)

There is **no inter-agent messaging primitive** — the hooks object is exactly `{agent, parallel, pipeline, log, phase, workflow}`; `agent()` is one-shot and stateless, with no handle, no `sendMessage`, no continuation opt. (The main-loop *Agent tool* has `SendMessage` to continue an agent with its context intact — but that is the orchestration layer, not the workflow `agent()` hook.)

You build a conversation anyway by **looping two+ agents and persisting a shared object between them** — the **blackboard** pattern. The conversation's state is data the *script* owns; the agents are pure functions over it (`nextState = agent(render(state))`). The persisted object *is* the memory; the agents stay stateless.

```
let state = { transcript: [], positions: {}, converged: false }
let round = 0
while (!state.converged && round++ < MAX) {
  const a = await agent(`You are A. State:\n${JSON.stringify(state)}\nRespond.`, { schema: TURN })
  state.transcript.push({ who: 'A', ...a }); state.positions.A = a.position
  const b = await agent(`You are B. State:\n${JSON.stringify(state)}\nRespond.`, { schema: TURN })
  state.transcript.push({ who: 'B', ...b }); state.positions.B = b.position
  state.converged = a.position === b.position           // cold-JS loop control, no agent
}
```

Persisting a **structured** object (each agent returns schema'd output you merge in) beats a raw transcript: the shared memory carries typed state (positions/scores/open-threads/belief-state), not just chat lines. Properties that a real stateful agent-conversation does *not* give you: the state is **inspectable/branchable** (plain object — fork it, rewind it, run two B's and compare); **resume-clean** (rebuilt by replaying the cached `agent()` calls; merge is cold JS, so deterministic); and **loop control is free** (the convergence/stop check is cold logic, not a paid turn).

Limits: it is **serial** (turn-based, no parallelism within the dialogue), state is **re-sent every turn** so tokens grow with it (persist a compact object; prune/summarize the transcript rather than dragging the full log), and the object lives in script scope **for the run only** — return it out, or seed the next run via `args`, to keep it.

Common shapes: **debate** (two arguers + a judge agent reads the transcript), **critic/refine** (generator → critic → revise until approved or capped), **negotiation** (two agents converge on a shared `state.positions`).

### Sub-workflows: `workflow()` composition (depth-1)

A workflow can spawn another workflow inline via the `workflow(nameOrRef, args?)` hook — returns the child's result. `nameOrRef` is a string name (same registry as `Workflow({name})`, so the **bundled** `deep-research`/`code-review` are callable) or `{scriptPath}` to a file you Wrote.

```
const research = await workflow('deep-research', 'tradeoffs of X?')       // bundled, by name
const checked  = await workflow({ scriptPath: '/abs/sub.js' }, { items })  // your own script
```

**Nesting is one level only** — verified: the child's scope replaces `workflow` with a rejecting stub (`"workflow() cannot be called from within a child workflow — nesting is limited to one level. Inline the inner script or call its agents directly."`). Grandchildren throw. Errors that throw (catch to degrade): unknown name, `Workflow script file not found` (bad scriptPath), child syntax error.

**The child shares the parent's run context by reference** — it does NOT get a fresh allotment (decoded child context `{__proto__:null, budget:e.budget, …}`):

```
shared resource              consequence
token budget (budget:e.budget)  child tokens count toward the SAME spent(); same remaining()
concurrency semaphore           child agents queue through the parent's Xit(fFp), not a second pool
agent counter (DKa=1000)        child agent() calls count toward the parent's 1000-lifetime cap
abort signal                    stopping the parent kills the child (clean teardown)
```

Child agents appear under a `▸ name` group in `/workflows`. So `workflow()` is **depth-1 in-script composition** (a top-level orchestrator calling a couple of saved/bundled sub-workflows). For deeper trees, or a human gate between sub-workflows, the **main loop is the unlimited orchestrator** — chain workflows from there (no nesting cap, no shared per-run 1000-agent ceiling, and HITL lives there). Net: `workflow()` = one level of headless sub-composition; the main loop = unlimited composition + the HITL layer.

### Telemetry & observability

Four layers, but mind *who* can see each — the human and the script observe at different granularities:

```
layer                     who sees it        when            granularity
/workflows live stream    human / harness    during run      per-agent mid-flight: lastToolName, tokens, duration, state
log() / recordFailure()   human (narrator)   during run      author-emitted lines; recordFailure pushes to the run's failure array
budget.spent/remaining()  the SCRIPT         during run      live token counts (drive loops)
agent() return value      the SCRIPT         at completion   the ONLY thing the script sees from a subagent
return {...stats}          human / caller     after run       author-defined summary telemetry
completion notification   human / caller     after run       agent_count, subagent_tokens, tool_uses, duration_ms, full workflowProgress[]
on-disk transcript dir    forensic           after run        run-snapshot JSON + journal.jsonl + per-agent agent-<id>.jsonl
```

**The load-bearing distinction:** the *human/harness* sees live per-agent progress (tool calls, tokens) as it happens; the *script* sees **only return values, only at completion**. A subagent's mid-flight state is invisible to the script — you cannot branch logic on "how a subagent is doing," only on what it *returned*. So **telemetry-driven logic must ride the return value**: if a subagent needs to "report" something the script acts on, make it a field in the schema. (`budget` is the one live signal the script CAN read mid-run, which is why budget-loops work.)

The full DSL surface is `{agent, parallel, pipeline, phase, log, workflow, recordFailure}` — `recordFailure(x)` is the author's deliberate-failure-telemetry channel (pushes to the run's failure list, surfaced in logs) alongside `log()` and the `stats` block.

> Worktree isolation is pure filesystem (an isolated git worktree for parallel edits) — it grants NO communication. No workflow subagent can `SendMessage` (worktree or not); they are ephemeral, one-shot, unaddressable. `SendMessage` belongs to the persistent main-loop **Agent** layer. A subagent's only channel back is its return value — schema it.

### decisionNode: checkpoint-continuation (HITL mid-flow, legally)

A workflow can't pause for a human — but it can **terminate with a continuation**, which buys the same thing. A decisionNode is an early `return`, not a suspend: when a stage's condition trips (e.g. "must ask the user"), the workflow stops generating and returns a structured checkpoint instead of finishing its phases.

```
// at a phase boundary (cleanest place — state is clean to compress):
if (needToAsk(state)) {
  return { status: 'NEEDS_INPUT', questions: [...], resumeState: compress(state) }
}
// else fall through to the next phase
```

The **conductor (skill / main loop) trampolines** — the only layer where a human gate is legal: it sees `status:'NEEDS_INPUT'`, asks (`AskUserQuestion`), then launches the *next* workflow with `args: { ...resumeState, answers }`. The human gate becomes a **seam between runs**, and the workflow itself chooses where the seams fall.

- **It's a chain of workflows, not one run.** Each segment runs decision-to-decision; each answer starts a *new* workflow. You cannot keep one run alive across the gate.
- **`resumeState` must be self-contained.** The next segment is a fresh headless burst with zero memory of the first — the compressed blob *is* the continuity (blackboard discipline). Compress deliberately; include everything the next phase needs cold.
- **Persistence tiers:** same-session → the conductor just holds `resumeState` in context (no disk). Across a full stop/restart → the decisionNode's **agent** writes `resumeState` to disk (VM body has no fs; a subagent with Write does it) and returns the path; a fresh session reads it and launches the continuation.
- **"Compress state as the next workflow" — two readings.** Default: state-as-`args` into a *fixed* next workflow (safe, the blob is the continuity). Advanced: generate the next workflow *script* (self-authoring, below) when the next segment's shape — not just its data — must change.
- **Not `resumeFromRunId`.** That replays the *same* script from cache (recovery/iteration). A decisionNode starts a *new* workflow consuming compressed state via `args` — different mechanism.
- **Land it at a phase boundary.** Tripping mid-`pipeline`-item is messier — return partial results + the question and let the conductor decide what to re-run.

This is the named primitive under the conductor pattern: story-space's beam-search loop and plan-forge's HITL gate are both decisionNodes ("return a checkpoint, main loop gates, relaunch").

### Self-authoring / generative workflows

A workflow whose *output is another workflow*. Three layers, each with a ceiling:

1. **Generate source.** An `agent()` returns script text (schema'd) or writes a `.js` to disk with its Write tool. The VM body has no fs — only a subagent can write the file.
2. **Author-and-run inline, once.** `workflow({scriptPath})` reads the file **live at call time** (resolved `resolve(cwd, scriptPath)`; throws `Workflow script file not found` otherwise), so a file a subagent just wrote is immediately runnable in the same run:
```
await agent("Design a workflow for X. Write it to /tmp/gen.js.")   // subagent Writes
const result = await workflow({ scriptPath: '/tmp/gen.js' })       // reads it live
```
But the **depth-1 nesting cap binds**: the generated child runs with `workflow` stubbed, so it cannot author-and-run a third. Inline self-authoring is **one hop, not recursion**.
3. **Unbounded → trampoline through the main loop.** Return the generated path out; the main loop relaunches it; wrap in `/loop` or `/goal` for an autonomous self-authoring loop (`workflow → {nextScriptPath} → main loop launches → …`). The main loop is the trampoline — no nesting cap, and relaunch lives there.

Catches: **validate before running** — `workflow({scriptPath})` *throws* on syntax/`meta` errors; `try/catch` or lint the generated script with a subagent first (never run generated orchestration blind). **Resume needs stable generation** — the generator `agent()` is cached, but if it emits a different script on replay, the downstream chained-hash diverges. Cleanest framing: a **designer** workflow emits a spec → an `agent()` renders it to a script → validate → run or hand back (this is the `skill-creator`/meta pattern; the `workflow-author` skill is the knowledge such a designer-agent needs in its prompt).

## What this means for authoring

The eight consequences that most change how you write a workflow:

1. **pipeline has no stage barrier and is not itself throttled.** Item-chains run fully independently and all start at once; the only concurrency limit is the shared agent semaphore, applied only where a stage calls `agent()`. Use pipeline for per-item start-to-finish fan-out; use chained `parallel()` calls when you need a true "everyone finishes stage K first" barrier.

2. **A stage returning `null` silently drops the item's remaining stages — with no log.** This is indistinguishable from a throw except a throw also logs. Return a sentinel object, never `null`, unless "drop this item" is what you mean.

3. **`parallel` and `pipeline` use `allSettled`, so one slot's failure never sinks the batch.** Both always resolve to a same-length, index-aligned array with `null` in failed/skipped/dropped/null-returned slots. You cannot `try/catch` a single slot — null-check every element.

4. **Concurrency is one shared per-run semaphore (`L=Xit(fFp,N)`) across `agent`/`parallel`/`pipeline`, capped at `clamp(cpus-2, 2, 16)`.** Fanning out 50 thunks does not run 50 agents. There is no per-call concurrency knob; throttle by structuring work, not by batch size.

5. **Resume replays the longest unchanged *prefix* of `agent()` calls; the first edit onward runs live.** The cache key chains over all prior calls and a diverge flag latches on the first miss. Order expensive/stable work early and experimental work late. Iterate cheaply by re-invoking with the same `scriptPath` + `resumeFromRunId`.

6. **Cache identity = prompt + `{schema, model, effort, isolation, agentType}` only.** Changing only `label`/`phase`/`stallMs` reuses the stale cached result. For N distinct samples, vary the prompt (with the index) — not the label.

7. **The token budget is output-tokens-only and a shared, turn-scoped hard ceiling** across the main loop, this workflow, and any child workflows. Do your most valuable work first; later spawns get cut off once the pool drains. Any budget-driven loop MUST guard with `budget.total && …` (else `remaining()` is Infinity) AND should carry an independent hard iteration cap — the `DKa=1000` agent cap exists precisely because budget loops misbehave.

8. **`null` and `throw` are distinct failure channels.** `agent()` returns `null` only on user-skip or terminal API error; a schema agent that never produces valid output, an invalid schema, a persistent stall, and budget exhaustion at a bare top-level `await agent(...)` all **throw**. Inside `parallel`/`pipeline`, throws degrade to `null` slots. Determinism is enforced (no `Date.now()`/`Math.random()`/zero-arg `new Date()`) — inject time/seed via `args`.

## The mesh lineage — and what the DSL deliberately can't do

The Workflow DSL is the **deterministic-skeleton extract of the TX "mesh" model** (the `deep-research` and `code-review` workflows were ported from TX meshes). A mesh is an FSM-over-agents — `routing[agent][outcome] → target` edges over a file **blackboard** (the `manifest`), with persistent agents, mid-run HITL, dynamic dispatch, and runtime guardrails. The DSL keeps the *happy-path skeleton* and drops the *adaptive layer*. Knowing the boundary answers the prior question — **"should this even be a workflow?"**

What ports cleanly (mesh → DSL): sequential routing → `pipeline()`; intra-agent fan-out → `parallel()`; the manifest blackboard → threaded artifacts / closure state; coordinator states → `phase()`; an adversarial confidence loop → a `while` with a gate; outcome branches → host `if`/`switch`.

What the DSL has **no equivalent** for — if your design needs any of these, it wants a mesh/agent-orchestration, not a workflow:

- **Mid-run HITL *input*.** No pause-for-input primitive inside a run — no ask-the-human, no approve-and-continue. A workflow runs headless to completion. The *only* mid-run human levers (via `/workflows`) are **subtractive**: observe progress, **skip** an agent (→ that `agent()` returns `null`; "only for truly trivial tasks"), or **stop** the run. You can intervene by subtraction, never by feeding input in. (`SendMessage` does **not** reach inside a run — it's the team/peer-agent + persistent-Agent-tool channel, not a workflow hook.) The one pre-run gate is a usage-consent prompt, not mid-flight.
  - **But HITL *is* achievable at the orchestration layer** — the gate lives in the main loop *between* runs, two ways: (a) **stop + resume** — `TaskStop`, inspect the journal/results, edit script/args, relaunch with `{scriptPath, resumeFromRunId}` (unchanged prefix replays, edit onward runs live) = "stop between stages, change something, continue"; (b) **chain runs** — workflow A returns to the main loop → `AskUserQuestion` → workflow B launched with the answer in `args`. So a "pause mid-run" gate (e.g. a mesh's `→ core`) converts to a **workflow boundary**: resolve to the gate, return, ask in the main loop, dispatch the next segment. The granularity is *between invocations*, not *between pipeline stages in one script*. For a genuinely interactive, stoppable, message-able agent, use the **Agent tool + `SendMessage`** instead — that's the persistent/interactive path, one layer up from workflows.
- **Persistent / resumable agents.** Each `agent()` is one-shot and stateless; there is no `continuation`-style agent that keeps its conversation across calls. Multi-turn behavior is script-threaded (the blackboard pattern), not agent-held.
- **Runtime-decided re-routing / inter-agent back-channels.** The graph is author-fixed. An agent cannot, at runtime, choose to re-invoke an upstream stage or message a non-wired peer ("get me more data"). All branching is host control-flow you wrote.
- **Live inter-agent messaging.** No message bus between agents (see the blackboard section); convergence is via shared script state only.
- **Dynamic topology / dispatch.** No central dispatcher naming targets at runtime — fan-out shape is fixed at authoring time.

Decision rule: **deterministic skeleton (fan-out, bounded loops, verify, synthesize) → workflow. Interactive, adaptive, or persistent-agent work (a game you play, a live research dialogue, runtime-routed coordination) → keep it a mesh / main-loop Agent orchestration.** A common hybrid: an interactive shell (main loop) that dispatches the *locked, deterministic* sub-task as a workflow — e.g. narrative-engine keeps its interactive turn, but a locked-intent turn-*resolution* (gravity → entropy(seed via `args`) → ∥sim → oracle-retry → ∥narrator → scribe) is a clean pipeline.
