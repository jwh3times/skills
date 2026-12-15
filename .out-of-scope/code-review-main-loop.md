# Running code-review's axes in the main loop

`/code-review` keeps running its two axes, Standards and Spec, as two sub-agents that each start
with a fresh context. Neither brief sets a word limit. This repository leaves the installed skill
intact and gives no shared `AGENTS.md` instruction to run the review inline or fan out only on a
large diff.

## Why this is out of scope

The sub-agents are there for independence, not for parallelism. The session that runs
`/code-review` is usually the one that just wrote the code, as `/implement` does once it commits,
and an agent reviewing its own work is biased toward its own solution. A fresh context sees the
diff, the standards and the spec without the reasoning that produced the code. Running both axes
in the main loop gives up exactly that, however small the diff, so "fan out only when the diff is
large" does not help either: a small diff written by the same session is just as biased.

Upstream gives that bias as the reason the two axes run in separate sub-agents. The
`mattpocock/skills` snapshot at `793bb190af` still asked each agent for a report under 400 words.
By `4cf254eb8a`, upstream had removed both word limits and kept the two independent reviews.

The skill also comes from the pinned `mattpocock/skills` snapshot, which is never edited here
(`settings/agents-md.md`). A local override would put this repository's text at odds with the
skill's own in every consumer, for a cost (two sub-agents re-reading the diff) that buys the
independence the review exists for.

## Prior requests

- #184: "code-review: decide whether review still fans out to two word-capped sub-agents"
