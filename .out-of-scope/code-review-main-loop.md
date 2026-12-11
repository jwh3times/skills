# Running code-review's axes in the main loop

`/code-review` keeps running its two axes, Standards and Spec, as two sub-agents that each start
with a fresh context. Their reports stay capped at "Under 400 words". Nothing in this repository
changes that: no edit to the installed skill, and no shared `AGENTS.md` text telling agents to run
the review inline, fan out only on a large diff, or treat the caps as soft.

## Why this is out of scope

The sub-agents are there for independence, not for parallelism. The session that runs
`/code-review` is usually the one that just wrote the code, as `/implement` does before it commits,
and an agent reviewing its own work is biased toward its own solution. A fresh context sees the
diff, the standards and the spec without the reasoning that produced the code. Running both axes
in the main loop gives up exactly that, however small the diff, so "fan out only when the diff is
large" does not help either: a small diff written by the same session is just as biased.

Upstream says the same. `mattpocock/skills` kept both the fan-out and the word caps in its change
after v1.3.2 (`793bb190af`, 2026-12-03, "code-review: review uncommitted work too"), and its docs
give that bias as the reason the two axes run in separate sub-agents.

The skill also comes from the pinned `mattpocock/skills` snapshot, which is never edited here
(`settings/agents-md.md`). A local override would put this repository's text at odds with the
skill's own in every consumer, for a cost (two sub-agents re-reading the diff) that buys the
independence the review exists for.

The word caps have not cut a review short in practice. If a review of a large diff is ever seen
dropping findings to fit, that is evidence to take upstream, where the skill's text lives.

## Prior requests

- #184: "code-review: decide whether review still fans out to two word-capped sub-agents"
