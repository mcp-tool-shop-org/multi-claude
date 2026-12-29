# multi-claude: how it works

Mapped at 2026-12-29 from commit d696e7c by Atlas 1.28.0.

## What this is

11 parts, mostly TypeScript (344 files), JavaScript (4), CSS (3), Astro (1) and HTML (1). Work enters through 5 doors; the busiest is CI, which reaches 5 parts. It deploys a site to GitHub Pages. People run multi-claude.

## What changed since 2026-12-08 (88b5a72)

- control-plane-monitor now imports src.
- CI's push trigger now also names `eslint.config.js`, `main` and `site/**` and no longer names `site/astro.config.mjs`, `site/package-lock.json` and `site/package.json`.
- CI now also runs apps/control-plane-monitor/src/, apps/control-plane-monitor/vite.config.ts, site/astro.config.mjs and 5 more.
- @mcptoolshop/multi-claude (package.json) is a new package. It loads src/index.ts.
- .github/dependabot.yml is now read by test/site-a11y.test.ts.
- .github/workflows/ci.yml is now read by test/site-a11y.test.ts.
- .github/workflows/pages.yml is now read by test/site-a11y.test.ts.
- And 6 more new writers and readers of places.
- 15 files added and 113 changed content, across 7 parts.

## What comes in

1. **CI.** On a pull request; on a push to main touching 12 paths; or by hand. Runs apps/control-plane-monitor/src/, apps/control-plane-monitor/vite.config.ts, site/astro.config.mjs and 82 more; builds bin/ and src/; checks test/.
2. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
3. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`41 22 * * 5`), Friday at 22:41 UTC; or by hand. Runs no file this map can see.
4. **multi-claude** (a command people run). Runs bin/multi-claude.ts.
5. **@mcptoolshop/multi-claude** (the package's entry, not published from here). Loads src/index.ts.

## What happens through CI

1. The workflow runs apps/control-plane-monitor/src/ and apps/control-plane-monitor/vite.config.ts in control-plane-monitor, site/astro.config.mjs and site/src/ in the site, and 80 files in test; it builds bin/ in bin and src/ in src; it checks test/ in test.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**multi-claude** (a command people run) runs bin/multi-claude.ts, reaches src, and runs git.

**@mcptoolshop/multi-claude** (the package's entry, not published from here) loads src/index.ts.

## What breaks what

- **src** is imported by 2 parts (bin, control-plane-monitor), and by 1 more only from tests, is called over HTTP by 1 part (control-plane-monitor), and sits on the path of 3 doors.
- **bin** is imported by no other part and sits on the path of 2 doors.
- **the site** is imported by no other part and sits on the path of 2 doors.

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

People write .claude/, .github/, docs/, reports/, the repository root and site/; 4 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → bin/multi-claude.ts

Read those in order to follow one pull request end to end.

## What this map cannot see

- 4 writes and 13 reads use paths built at run time and are not named here.
- 9 writes and 164 reads go to a path their caller passes, not to this repository.
- 2 reads go to the directory the command is run in, not to this repository.
- 1 command is built at run time and not followed.
- control-plane-monitor calls src over HTTP at 6 routes, a link no import shows: the map draws it, and no door's reach follows it.
- Statistics confidence is low: fewer than 30 qualifying commits in the window, and fewer than 25 source files reach 10 revisions.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
