# @happyskillsai/skill-drift-check — working rules

Read this before changing anything in this repo.

This package runs **inside other people's CLIs, on other people's machines, from a version
already published to npm**. There is no build step, no staging environment, and no
hot-fix. A bug here surfaces as somebody else's tool misbehaving, and they will blame
their tool, not us. That asymmetry is why the rules below are strict for a package this
small.

---

## Test-driven development — the rule, not a preference

**Every change starts with a test that failed first.** Not "a test accompanies the
change" — a test that you wrote, ran, and *watched go red for the right reason* before
writing the fix. The order is the whole point: a test written after the code mostly
proves the code does what it already does, not what it should do.

### Fixing a bug

1. **Reproduce it as a failing test first.** If the existing suite did not catch it, that
   is a coverage hole, and the reproducing test is mandatory — before the fix.
2. **Confirm it is red for the right reason.** Read the failure message. A test red
   because of a typo, a bad fixture, or a wrong import proves nothing.
3. Only then fix, until it goes green.
4. **Run the whole suite**, not just your file. A fix that closes one hole and opens
   another is still a failure.

### Adding a feature

Write the failing test for the not-yet-built behaviour, watch it fail, then implement
until green. If the feature has a "should NOT happen" side (it usually does), test that
too — see negative controls below.

### Refactoring

Behaviour must not change, so the test is **parity**: the existing suite must stay green
without being edited. If you find yourself changing a test to accommodate a refactor, it
was not a refactor.

---

## Four rules that came from real defects in this repo

These are not abstractions. Each one is here because it already went wrong.

### 1. Every test needs a negative control

A test that only asserts "the nudge appears" also passes when the nudge appears *always*.
A fix that silences everything looks identical to a fix that works, if you only ever
assert the positive case.

Every behavioural test should have a partner asserting the **opposite** condition:

- verdict shown past the TTL → **and** withheld past the ceiling
- `missing` reported when every scope reported → **and** suppressed when one did not
- drift reported on an advance → **and** *not* reported on a rollback

### 2. A test that cannot fail is not a test

This repo shipped a test named *"a locally bumped (ahead) skill is NOT reported as
behind"* that asserted with byte-identical inputs on both sides. It passed under any
implementation that was not outright broken. It was named for a guarantee it never
exercised — and that guarantee was, in fact, broken at the time.

**Before trusting a test, break the code and watch it fail.** For anything load-bearing,
do it explicitly: copy the package to a scratch directory, delete the line the test is
supposed to protect, and confirm the right test goes red. If it stays green, the test is
decoration.

### 3. Check the test COUNT, not just the colour

A change to the test script once made the suite report **"1 test passed"** — it had
stopped discovering test files and was running a directory as a single vacuous unit. All
green. Strictly worse than the loud failure it replaced.

Whenever you touch test tooling, config, or file layout, **compare the count before and
after.** Green with the wrong denominator is the most dangerous state this repo can be in.

### 4. Test the failure modes, not just the happy path

Of the 13 defects found in this package's first review pass, **every one lived in
failure-mode behaviour**: error boundaries, concurrency ordering, process lifetime,
comparison direction, cross-platform path identity, partial evidence. Zero were in the
main flow, which had been carefully reasoned about and worked fine.

When you add anything, ask explicitly:

- What happens when the adapter **throws**? When it **hangs**?
- What happens if this runs **twice concurrently**, or if state changes **mid-flight**?
- What happens on **Windows**? Behind a **symlink**?
- What happens when the comparison runs **backwards**?
- What does the user see if this **never succeeds again**?

---

## The gates

```bash
npm run verify        # lint + tests + coverage thresholds — run this before you commit
npm test              # tests only (portable across Node 18/20/22)
npm run test:coverage # tests + enforced coverage floor (Node 22+)
npm run lint          # eslint
```

**Coverage floor: 100% lines**, plus 95% branches and 95% functions, enforced by
`test:coverage`. This is not a vanity metric for a package this small — 100% of the lines
means every failure branch has been *executed at least once*, and those branches only run
when something has already gone wrong, so they are the least likely to be exercised by
hand and the most likely to be wrong when they finally matter.

If you add a line that cannot be covered, that is a signal to look at it. Unreachable
defensive code that reads as protection is worse than no protection: it invites the next
editor to assume a safety net that never fires. (One such wrapper was deleted from
`cache.js` for exactly this reason.) Delete it or make it reachable — do not lower the
floor.

**Lint is deterministic and therefore free.** There is no build step here, so an undefined
identifier in a rarely-taken branch will not surface until a user hits that branch on a
published version. Errors block; warnings do not. Never silence a rule to get green.

**Verify across Node versions when you touch tooling.** `engines` claims `>=18`, and that
claim has already been false once:

```bash
for v in v18.18.0 v20.14.0 v22.22.3; do ~/.nvm/versions/node/$v/bin/node --test; done
```

---

## Design invariants — do not break these without a very good reason

These are the promises the README makes. A change that violates one is a breaking change
to the package's whole reason for existing.

1. **`check()` is synchronous and never throws.** It reads a cache and returns. It is
   called by every host on every command; if it can take down `mycli --help`, it has done
   more damage than any staleness it might report.
2. **The refresh is fire-and-forget and swallows everything.** A failed probe leaves the
   previous verdict untouched — never a false all-clear.
3. **Verdicts expire.** Because a failed probe changes nothing, without a ceiling a dead
   registry would freeze a stale claim on screen forever.
4. **Only a registry *advance* is drift.** Never a local bump, never a rollback.
5. **Silence beats a confident wrong answer.** On partial evidence, report nothing — and
   make the suppression inspectable via `diagnostics()` so it cannot hide.
6. **Absent ≠ empty ≠ invalid.** `watch` omitted means "watch everything"; `watch: []`
   throws. Conflating states the caller acts differently on is a bug, not a convenience.

---

## Code style

- **Tabs** for indentation, **no semicolons**, **`snake_case`**, arrow functions.
- **CommonJS** (`require` / `module.exports`) — never ESM syntax.
- Keep the dependency list near-empty. `semver` earns its place because hand-rolled
  version comparison is a classic source of subtle bugs; almost nothing else would.
- Comments explain **why**, not what. If a line encodes a hard-won decision, say what goes
  wrong without it.

---

## Anti-patterns to reject in review

- A fix or feature with no test — or a test that was clearly written after the code.
- A test that was never observed red.
- Deleting, loosening, or rewriting a test to make a change go green.
- A positive-only assertion for behaviour that has a meaningful negative case.
- Lowering the coverage floor, or adding an eslint-disable to silence a real fault rule.
- A green suite whose test count silently dropped.
- New unreachable "defensive" code that no test can execute.
- Any change to the six design invariants above without saying so explicitly.
