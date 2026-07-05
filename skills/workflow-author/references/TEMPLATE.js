// TEMPLATE.js — starter for a new Claude Code Workflow
// A deterministic multi-agent orchestration script run by the Workflow tool.
// Responsibilities:
//   - declare meta (pure literal) so the harness can preview the run
//   - define JSON schemas for every structured agent stage
//   - fan out subagents via pipeline() (default) / parallel() (barrier)
//   - verify what matters, synthesize, and return a structured result + stats
//
// Replace the FIND → VERIFY → SYNTHESIZE skeleton below with your task.
// Delete what you don't use. Keep the gotchas in mind (see SKILL.md):
//   plain JS only · no Date.now/Math.random/new Date · no fs in the body
//   default to pipeline() · .filter(Boolean) every result · log() any cap you impose

export const meta = {
  name: 'my-workflow',                                  // kebab-case
  description: 'One line shown in the permission dialog.',
  phases: [                                             // one entry per phase() call
    { title: 'Find', detail: 'one agent per angle' },
    { title: 'Verify', detail: 'independent skeptic per candidate' },
    { title: 'Synthesize', detail: 'merge, rank, cap' },
  ],
}

// ─── Tunables ───
const VOTES = 3                 // skeptics per candidate
const KILL_AT = 2               // refutations needed to kill a candidate
const MAX_REPORT = 20           // cap on reported findings

// ─── Schemas (replace 'string' fields with your real shape) ───
const FIND_SCHEMA = {
  type: 'object', required: ['candidates'],
  properties: {
    candidates: { type: 'array', maxItems: 12, items: {
      type: 'object', required: ['title', 'detail'],
      properties: {
        title: { type: 'string' },
        detail: { type: 'string' },
        importance: { enum: ['high', 'medium', 'low'] },
      },
    }},
  },
}
const VERDICT_SCHEMA = {
  type: 'object', required: ['refuted', 'evidence'],
  properties: {
    refuted: { type: 'boolean' },
    evidence: { type: 'string' },
    confidence: { enum: ['high', 'medium', 'low'] },
  },
}
const REPORT_SCHEMA = {
  type: 'object', required: ['summary', 'findings'],
  properties: {
    summary: { type: 'string' },
    findings: { type: 'array', items: {
      type: 'object', required: ['title', 'confidence'],
      properties: {
        title: { type: 'string' },
        confidence: { enum: ['high', 'medium', 'low'] },
        detail: { type: 'string' },
      },
    }},
    caveats: { type: 'string' },
  },
}

// ─── Work-list ───
// Scout this inline in the main loop BEFORE launching, or derive from `args`.
const ANGLES = (Array.isArray(args) && args.length ? args : [
  { key: 'angle-a', prompt: 'Find candidates from angle A.' },
  { key: 'angle-b', prompt: 'Find candidates from angle B.' },
  { key: 'angle-c', prompt: 'Find candidates from angle C.' },
])

// ─── Find → Verify (pipeline: each angle's candidates verify as soon as it returns) ───
phase('Find')
const verified = await pipeline(
  ANGLES,

  // Stage 1: one finder per angle
  (a) => agent(
    a.prompt + '\n\nReturn concrete candidates. Structured output only.',
    { label: 'find:' + a.key, phase: 'Find', schema: FIND_SCHEMA }
  ).then(r => (r ? { angle: a.key, candidates: r.candidates } : null)),

  // Stage 2: 3-vote adversarial verify per candidate (barrier is local to this item)
  (found) => {
    if (!found) return null
    return parallel(found.candidates.map(c => () =>
      parallel(Array.from({ length: VOTES }, (_, v) => () =>
        agent(
          'Voter ' + (v + 1) + '/' + VOTES + '. Be skeptical — try to REFUTE this candidate.\n' +
          'Candidate: "' + c.title + '"\nDetail: ' + c.detail + '\n' +
          'Default to refuted=true if uncertain. Structured output only.',
          { label: 'v' + v + ':' + c.title.slice(0, 30), phase: 'Verify', schema: VERDICT_SCHEMA }
        )
      )).then(votes => {
        const valid = votes.filter(Boolean)
        const refuted = valid.filter(v => v.refuted).length
        const survives = valid.length >= KILL_AT && refuted < KILL_AT   // quorum + not killed
        log('"' + c.title.slice(0, 40) + '": ' + (valid.length - refuted) + '-' + refuted + (survives ? ' ✓' : ' ✗'))
        return { ...c, angle: found.angle, survives, refuted }
      })
    ))
  }
)

const candidates = verified.flat().filter(Boolean)
const confirmed = candidates.filter(c => c.survives)
log('Verified ' + candidates.length + ' → ' + confirmed.length + ' confirmed')

if (confirmed.length === 0) {
  return { summary: 'No candidates survived verification.', findings: [], stats: { found: candidates.length, confirmed: 0 } }
}

// ─── Synthesize ───
phase('Synthesize')
const impRank = { high: 0, medium: 1, low: 2 }
const top = [...confirmed].sort((a, b) => (impRank[a.importance] ?? 1) - (impRank[b.importance] ?? 1)).slice(0, MAX_REPORT)
const block = top.map((c, i) => '### [' + i + '] ' + c.title + '\n' + c.detail).join('\n\n')

const report = await agent(
  'Merge duplicates, group into findings, assign per-finding confidence, write a 3-5 sentence summary and caveats.\n\n' +
  '## Confirmed candidates\n' + block + '\n\nStructured output only.',
  { label: 'synthesize', phase: 'Synthesize', schema: REPORT_SCHEMA }
)

if (!report) {
  return { summary: 'Synthesis skipped — returning verified candidates raw.', findings: top, stats: { found: candidates.length, confirmed: confirmed.length } }
}

return {
  ...report,
  stats: {
    angles: ANGLES.length,
    found: candidates.length,
    confirmed: confirmed.length,
    reported: report.findings.length,
    agentCalls: ANGLES.length + (candidates.length * VOTES) + 1,
  },
}
