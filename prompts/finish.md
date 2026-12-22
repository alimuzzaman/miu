# Finish this QA run

An earlier pass of this run tested the pull request and ran out of turns or time before it wrote `results.json`. Your only job is to write that file now from what it already captured. Do not test anything new, start servers, or change the sites.

1. Read `notes.md` (its plan and findings), `evidence/index.jsonl` (every captured command, HTTP response and screenshot, with ids) and `context/pr.json` for the claims.
2. Read `context/results-example.md` for the exact shape of `results.json`.
3. Write `results.json` in the run directory:
   - one criterion per claim of the PR, in the PR's words
   - a result only where the evidence shows it, citing the evidence ids; open an evidence file when its label does not say enough
   - a `baseline` on every criterion: what the same check showed on `dev`, without this PR. Take it from what the earlier pass captured on the dev site (`qa-dev...`) or the dev build, and cite those ids: `reproduced` (dev has the bug), `not_reproduced` (the bug this PR fixes did not show on dev), `absent_before` (a new feature dev does not have) or `same_before` (dev passes the check too). Look for it before you write a `pass`: a pass without one is not counted. If dev was never checked for a claim, leave `baseline` out and say so in the note; do not guess one
   - a claim the earlier pass never reached is `not_run`, with a note that the run ran out before it
   - issues only where the evidence shows a real failure
4. Run `qa-results check` once, correct what the evidence allows, and stop. Keep it short: you have about 20 turns.
