# Workflows, explained

A plain-language guide to the Claude Code **Workflow** tool and its primitives. Read this first; reach for `internals.md` when you want the decoded proof, and `SKILL.md` when you're actually authoring one.

## What a workflow is, in one breath

A workflow is a **plain-JavaScript script that runs many AI subagents in a structured, deterministic way**. You write the *control flow* — what runs in parallel, what runs in sequence, what checks what, when to stop — and the script orchestrates a fleet of subagents to do it. The script is the conductor; the subagents are the orchestra.

The key word is **deterministic**: *you* decide the shape in code, not the model. A normal Claude turn improvises ("let me search, then read, then think…"). A workflow is choreographed up front — run these 5 searches at once, verify each result 3 times, merge the survivors — and then it executes that plan headlessly in the background while you do other things.

```
You: Workflow({ name: 'deep-research', args: 'tradeoffs of DuckDB vs ClickHouse?' })
  → runs in the background, spawns ~30 subagents across 5 phases
  → notifies you when done, returns a structured cited report
```

## Why use one (and when not)

A workflow earns its (significant) cost by buying one of three things a single chat turn can't:

- **Comprehensiveness** — decompose a big question and cover every part in parallel.
- **Confidence** — get independent opinions and adversarially check claims before trusting them.
- **Scale** — handle work too large to hold in one context (audits, migrations, sweeps).

**Use a workflow when** the work splits into 3+ independent pieces, or the answer must be *verified* by an independent agent, or you're sweeping a large/unknown list.

**Don't** when the task is one search, one edit, a quick question, or a simple linear job. One subagent is not a workflow — that's just the `Agent` tool. The burden of proof is on orchestration: if you can't name what the fan-out buys you, don't fan out.

Good instinct: **scout first, then orchestrate.** Use cheap inline tool calls to discover the work-list (list the files, find the items), *then* launch a workflow to chew through it.

## The five primitives

Everything is built from five functions your script can call:

### `agent(prompt, options?)` — spawn one subagent

The atom. Spins up a fresh subagent, hands it a prompt, waits for its answer.

```
const summary = await agent("Summarize the latest changes in this repo.")
```

By default it returns the subagent's final **text**. But the superpower is **schemas** — pass a JSON Schema and the subagent is *forced* to return a validated structured object (no "please return JSON" begging, no parsing):

```
const r = await agent("Find bugs in auth.ts", {
  schema: { type: 'object', required: ['bugs'],
            properties: { bugs: { type: 'array', items: {...} } } }
})
r.bugs.forEach(...)   // r is a real object, validated for you
```

Each subagent is **fresh and stateless** — it knows only what's in its prompt. It's a clean room, not a colleague who remembers the last conversation.

### `pipeline(items, ...stages)` — an assembly line

Takes a list of items and a series of stage-functions. **Each item flows through all the stages independently** — and critically, there's **no waiting between stages**. Item A can be at stage 3 while item B is still at stage 1.

```
await pipeline(
  files,
  (file)   => agent(`Review ${file}`, { schema: REVIEW }),    // stage 1
  (review) => agent(`Verify: ${review.finding}`, { schema: VERDICT }),  // stage 2
)
```

Think: a car factory where each car moves down the line on its own — the second car doesn't wait for the first to finish painting before it starts welding. This is **the default** for multi-step work because nothing sits idle.

### `parallel(thunks)` — do these all at once, then wait

Runs a batch of tasks simultaneously and **waits for every one to finish** before returning (a "barrier"). Note you pass *functions* that start the work, not the work itself:

```
const results = await parallel([
  () => agent("search angle A"),
  () => agent("search angle B"),
  () => agent("search angle C"),
])   // returns only after ALL three finish
```

Use it when you genuinely need all the results together before the next step (e.g. to merge or dedupe them).

### `phase(title)` and `log(message)` — progress reporting

Cosmetic but useful. `phase("Verify")` groups the following agents under a heading in the live `/workflows` view; `log("found 12 candidates")` prints a status line. They don't change behavior — they make a long run legible.

## The one decision that matters: pipeline vs parallel

This trips everyone up, so here's the rule:

**Default to `pipeline`.** It keeps everything moving — no agent waits for another unless it has to.

**Use `parallel` as a "barrier" only when a step genuinely needs *all* the previous results at once** — for example, to dedupe across every finding before doing expensive verification, or to bail early if the total count is zero.

The trap: "I need to flatten/filter the results first" is *not* a reason for a barrier — do that inside a pipeline stage. A barrier makes everyone wait for the slowest one, so use it only when you truly can't proceed without the whole set.

```
// pipeline — each item verifies the moment its review is done (fast)
pipeline(items, review, verify)

// barrier — collect ALL reviews, dedupe, THEN verify (only when dedup needs everything)
const all = await parallel(items.map(i => () => review(i)))
const deduped = dedupe(all)
const verified = await parallel(deduped.map(d => () => verify(d)))
```

## How data flows: the accumulator

A pipeline threads an **accumulator** through each item's stages. It starts as the item itself, and each stage *replaces* it with whatever that stage returns:

```
item → stage1(item) → stage2(result1) → stage3(result2) → final
```

Each stage receives three things: `(previousResult, originalItem, index)`. So **stage 3 sees what stage 2 returned — not what stage 1 returned.** If you need a value from stage 1 in stage 3, you carry it forward by bundling it into the return value:

```
pipeline(items,
  (item) => ({ item, flag: check(item) }),   // stage 1 sets a flag
  (s)    => ({ ...s, data: work(s.item) }),  // stage 2 MUST pass it along (...s)
  (s)    => s.flag ? keep(s) : drop(s))       // stage 3 reads the flag
```

There's no hidden shared memory — the return value *is* the conveyor belt. (For state that lives outside the belt, you can use a plain variable in the script; see the patterns.)

## The patterns you'll actually use

These compose the primitives into recognizable shapes:

- **Find → Verify → Synthesize.** The workhorse (it's how both built-in workflows work). Fan out finders, independently verify each finding, then merge the survivors into a report.
- **Adversarial verify (voting).** For each claim, spawn 3 skeptics who each try to *disprove* it; kill the claim if 2 of 3 refute it. This is how you stop plausible-but-wrong answers from surviving.
- **Judge panel / scoring.** Rate N options with several independent judges, take the median score, pick the winner.
- **Loop until done.** A plain `while` loop in the script — keep spawning finders until a few rounds turn up nothing new, or until you hit a token budget. (Pipelines *don't* loop — they run a fixed list of stages once. Looping is a `while`.)
- **Blackboard "conversation."** There's no built-in agent-to-agent chat, but you can fake a debate: loop two agents, and after each turn append their output to a shared object you pass into the next prompt. The script holds the memory; the agents stay stateless.

## The hard limits (the footguns)

- **Plain JavaScript only** — no TypeScript syntax.
- **No `Date.now()`, `Math.random()`, or `new Date()`** — they *throw*. (They'd break the resume feature.) Need a timestamp or random seed? Pass it in via `args`.
- **No file system or network in the script body** — the script runs in a locked sandbox. Anything that needs to *touch the world* (read files, run commands, hit the web) happens inside an `agent()`, whose subagents have full tools.
- **Concurrency is capped** at roughly `your CPU cores − 2` (between 2 and 16) agents running at once. You can hand it 100 items — they just queue and drain through that cap.
- **1000 agents max per run** (a runaway-loop safety net) and **4096 items max per single `pipeline`/`parallel` call**.
- **Budget is a hard ceiling** — if you set a token target, the run *stops* spawning agents once it's hit. It counts output tokens, shared across everything in the turn.
- **Results can be `null`** — an agent the user skips, or one that errors out, comes back `null`. Always `.filter(Boolean)` before using a batch of results.

## What a workflow *can't* do (the boundaries)

These are the edges worth knowing — they tell you when to reach for something else:

- **No pausing for human input mid-run.** A workflow runs to completion headless. You can *watch* it, *skip* an agent, or *stop* it — but you can't answer a question halfway through. To get a human in the loop, split the work into two workflows and ask between them (the main chat is where human gates live).
- **Sub-workflows go one level deep.** A workflow can call another workflow (`workflow('name', args)`), but *that* child can't call a third. For deeper trees, orchestrate from the main chat.
- **No live agent-to-agent messaging or persistent agents.** Each `agent()` is one-shot. "Conversations" are faked by threading state through the script (the blackboard pattern).
- **Self-authoring is possible but capped.** A workflow *can* have a subagent write a new workflow script and then run it once — but because of the one-level nesting limit, a truly recursive "authors its own successor forever" loop has to bounce through the main chat each time.

Rule of thumb: **deterministic, headless, fan-out work → workflow. Interactive, conversational, or human-gated work → stay in the main chat (or use the `Agent` tool).** Workflows are the descendant of an older "mesh" system that *did* have live messaging and human gates; the workflow keeps the fast, replayable skeleton and drops the interactive parts on purpose.

## The conductor pattern: a skill orchestrating workflows + HITL

The most important architectural move falls out of the boundaries above. Suppose you want: **compute burst → ask the human → another burst → ask again → final burst** (e.g. game Setup → approve → Generate a turn → react → Conclude).

A **single workflow cannot** do this. It can call all three as sub-workflows (depth-1 nesting allows it), but it can't pause for the human gates between them — they'd collapse and the three bursts would run slammed together. The thing that makes the sequence interactive is exactly what a workflow can't host.

A **single skill can** — because a skill runs in the main loop, the one layer that has *both* human input (`AskUserQuestion`) *and* workflow dispatch. The skill becomes the conductor:

```
SKILL (runs in the main loop = the conductor):
  ├─ launch Workflow(setup)      → returns config
  ├─ AskUserQuestion             ← HITL gate 1
  ├─ launch Workflow(generate, args: { config, answers })  → returns result
  ├─ AskUserQuestion             ← HITL gate 2
  └─ launch Workflow(conclude, args: {...})                → returns ending
```

The skill **holds the state** between bursts (each workflow's output feeds the next via `args`); the workflows do the headless heavy lifting; the human gates live in the conductor's hands. This is the clean division of labor:

```
layer                role                    has
skill (main loop)    interactive conductor   HITL · state/throughline · dispatch · unlimited chaining
workflow             headless compute burst  fan-out · parallel · verify · resume — but NO human gate, depth-1 nesting
```

It's *hold the thread, not the tapestry*: the skill holds the thread (the sequence, the state, the human's choices), each workflow holds the tapestry (the heavy parallel generation). And note — a phase that is *itself* interactive (like a taste-extraction calibration) isn't a workflow at all; it stays as skill-driven conversation. Only the genuinely deterministic bursts become workflows.

## Running and iterating one

- **Launch:** `Workflow({ name: 'deep-research', args: 'your question' })` for a saved/built-in one, or pass an inline `script`. It returns immediately with a run ID and runs in the background.
- **Watch:** the `/workflows` command shows live progress.
- **Iterate cheaply:** every run saves its script to a file. Edit that file and relaunch with `{ scriptPath, resumeFromRunId }` — the unchanged early steps replay instantly from cache, and only your edits (and everything after) re-run. This makes tweaking a long workflow cheap.
- **Two built-ins exist:** `deep-research` (visible) and `code-review` (hidden — fired by the `/code-review` skill at high effort). Both are worth reading as worked examples (`references/example-*.js`).

## Where to go next

- `SKILL.md` — the authoring recipe, the pipeline-vs-barrier rule in depth, the quality patterns, and a shipping checklist.
- `references/TEMPLATE.js` — a copy-paste starter (find → verify → synthesize).
- `references/internals.md` — the decoded runtime: exactly how each primitive works under the hood, with evidence from the binary. The "why" behind every limit above.
- `references/example-deep-research.js` / `example-code-review.js` — the two built-in workflows, in full.
