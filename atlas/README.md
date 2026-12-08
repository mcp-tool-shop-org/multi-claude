# multi-claude: how it works

Mapped at 2026-12-08 from commit 88b5a72 by Atlas 1.28.0.

## What this is

11 parts, mostly TypeScript (329 files), JavaScript (4), CSS (3), Astro (1) and HTML (1). Work enters through 4 doors; the busiest is CI, which reaches 3 parts. It deploys a site to GitHub Pages. People run multi-claude.

## What changed since 2026-12-05 (4a92b8d)

- CI now also runs test/fuzz/.
- CI now also checks test/.
- OpenSSF Scorecard (.github/workflows/scorecard.yml) is a new door. It starts on a `branch_protection_rule` event; on a schedule (`41 22 * * 5`), Friday at 22:41 UTC; or by hand. It runs no file this map can see.
- 5 files added and 45 changed content, across 4 parts.

## What comes in

1. **CI.** On a pull request; on a push touching 13 paths; or by hand. Runs test/claim.test.ts, test/commands/, test/console/ and 54 more; builds bin/ and src/; checks test/.
2. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
3. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`41 22 * * 5`), Friday at 22:41 UTC; or by hand. Runs no file this map can see.
4. **multi-claude** (a command people run). Runs bin/multi-claude.ts.

## What happens through CI

1. The workflow runs 70 files in test; it builds bin/ in bin and src/ in src; it checks test/ in test.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**multi-claude** (a command people run) runs bin/multi-claude.ts, reaches src, writes to .multi-claude/workers/, which is not tracked, and runs git.

## What breaks what

- **src** is imported by 1 part (bin), and by 1 more only from tests, is called over HTTP by 1 part (control-plane-monitor), and sits on the path of 2 doors.
- **bin** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

No two source files changed together often enough to name.

Window: 180 days; a pair counts from 3 shared commits, since the window holds fewer than 30 qualifying commits.

## What no test touches

- **bin** is imported by no test.
- **control-plane-monitor** is imported by no test.

## Written but never read

- **.multi-claude/drill/drill-report.json** is written by test/drill/stop-drill.ts (a test) and read by nothing else in this repository.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

- **.multi-claude/drill/drill-report.json** is written by test/drill/stop-drill.ts (a test) when run from the repository root, and committed.

## Hand-authored

People write .claude/, .github/, docs/, reports/, the repository root and site/; 3 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → bin/multi-claude.ts

Read those in order to follow one pull request end to end.

## What this map cannot see

- 3 writes and 5 reads use paths built at run time and are not named here.
- 3 writes go to places this repository does not track, so they are not listed as generated.
- 3 writes and 133 reads go to a path their caller passes, not to this repository.
- 1 command is built at run time and not followed.
- control-plane-monitor calls src over HTTP at 6 routes, a link no import shows: the map draws it, and no door's reach follows it.
- Statistics confidence is low: fewer than 30 qualifying commits in the window, and fewer than 25 source files reach 10 revisions.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
