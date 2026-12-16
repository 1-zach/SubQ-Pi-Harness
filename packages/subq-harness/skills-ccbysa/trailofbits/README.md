# Trail of Bits skills, CC BY-SA 4.0 - internal use only, never distribute

**These skills are for internal use only. They must never be distributed**, in
any form, with or without the harness.

They are adapted from Trail of Bits' `trailofbits/skills` under CC BY-SA 4.0,
which is a ShareAlike licence: see `LICENSE` for the legal code and `NOTICE` for
the attribution, the pinned commit and exactly what changed in each skill.

## Why a folder of its own

Everything under this folder is CC BY-SA. Nothing of it may leak into the rest
of the repository - no copied text in other skills, docs, AGENTS.md or tests - so
it lives in one place and a test (`scripts/test/ccbysa-containment.test.mjs`)
fails if CC BY-SA text or a fingerprint of a file from here appears anywhere
else. Docs may describe and link to it; they never quote it.

## It is not installed by default

The harness loads the skills in `package.json`'s `pi.skills` (`./skills` only).
These load only when an installer run asks for them:

    ./install/install.sh --extras trailofbits

which adds this folder to the skills paths for that box. It is opt-in because it
is a licence obligation, not only a preference: a box that has it carries
CC BY-SA material.

It is also excluded from any npm package (`package.json`'s `files` and
`.npmignore`), and a test proves `npm pack --dry-run` does not include it.

## What is here

Nine skills from `trailofbits/skills` at
`c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5`: audit-context-building,
agentic-actions-auditor, differential-review, mutation-testing,
property-based-testing, regression-hunt, semgrep-rule-creator,
supply-chain-risk-auditor and trailmark.
