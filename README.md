# @happyskillsai/skill-drift-check

Passive drift detection for AI agent skills installed alongside a CLI.

Your CLI updates itself. Your skills don't — and that asymmetry is structural, not an
oversight. A CLI run through `npx` is always latest by construction. The skills it
installs are **pinned on disk on purpose**, so they sit exactly where they were installed
until somebody deliberately updates them. Weeks later the user is running current tooling
against stale expertise, and nothing anywhere says so.

This package is the missing half: it tells the user their installed skills have fallen
behind, without ever making them wait for the answer.

```bash
npm install @happyskillsai/skill-drift-check
```

## The shape of the problem

Anything with a **skill + CLI** architecture has two things that can fall behind, on
completely different clocks:

|  | Drifts under `npx`? | Drifts under a global install? |
|---|---|---|
| The CLI itself | No — always latest | **Yes** |
| Its installed skills | **Yes** | **Yes** |

Both are covered here, sharing one cache and one refresh schedule, so the user gets one
coherent answer rather than two banners racing on the same stderr.

## The contract

**A drift check must never cost the user anything.** Everything below follows from that:

- **`check()` is synchronous.** It reads a cached verdict and returns. No `await`, no
  network, no measurable latency added to the command it rode in on.
- **The refresh is fire-and-forget.** A stale cache triggers a background probe whose
  result is used on the *next* run. Every error is swallowed — a drift probe that breaks
  the host command has done far more damage than the staleness it was reporting.
- **A failed probe changes nothing.** The previous verdict survives rather than being
  cleared to a false all-clear, and the next run retries.
- **Verdicts expire.** Because a failed probe leaves the cache alone, an offline laptop
  or a dead registry would otherwise freeze the last verdict on screen forever. Past
  `max_age_ms` (default 7 days) the check reports *nothing*. Silence is honest; a
  confident month-old claim is not.

## Quick start

```js
const { create_checker } = require('@happyskillsai/skill-drift-check')

const checker = create_checker({
  name: 'my-cli',                       // namespaces the cache file
  scopes: [
    { id: 'local',  root: () => find_project_root() },
    { id: 'global', root: () => path.join(os.homedir(), '.agents') }
  ],
  list_installed: async ({ id, root }) => read_my_lockfile(root),
  check_registry: async (names) => askMyRegistry(names)
})

// At the top of your command dispatch:
const verdict = checker.check()
if (verdict) for (const line of checker.format(verdict)) process.stderr.write(`  ${line}\n`)
```

### Adapters

The package owns the *machinery* — cache, scopes, scheduling, expiry, invalidation,
verdict shape. It knows nothing about your lock format or your registry, which is what
lets it work with any of them. You supply two functions:

**`list_installed({ id, root })`** → a map of installed skills:

```js
{ 'owner/name': { version: '1.0.0', revision: 'abc123' } }
```

`revision` is any opaque token your registry uses to identify exact content — a git
commit, a content hash, a build id. Optional but recommended: it catches a republish that
reused the same version string, which a version comparison cannot see.

> **Return `{}` for a lock file that does not exist — do not throw.** "No lock yet" means
> "no skills installed here", which is a perfectly good answer and the normal state of the
> global scope on a fresh machine. A scope that throws instead is treated as *unable to
> report*, and since `missing` requires every scope to report (see above), an adapter that
> throws `ENOENT` will suppress the missing-skill nudge indefinitely. Reserve throwing for
> a lock you genuinely could not read.

**`check_registry(names, { id, root, signal })`** → what the registry currently has:

```js
{ 'owner/name': { latest_version: '2.0.0', revision: 'def456', unavailable: false } }
```

Set `unavailable: true` for anything you couldn't answer for — auth denied, deleted,
rate-limited. It is treated as *no verdict*, never as "up to date".

**Pass the `signal` through to your `fetch`.** The refresh isn't awaited, but a pending
socket is a live handle: Node will not exit until it settles, so an unbounded adapter
stops costing latency and starts costing the user wall-clock at the end of every command.
The signal aborts after `timeout_ms`.

```js
check_registry: async (names, { signal }) =>
  (await fetch(url, { signal, method: 'POST', body: JSON.stringify({ names }) })).json()
```

### Only a registry advance counts as drift

The comparison runs against the revision recorded **at install time**, and never looks at
the working tree. A skill whose author bumped it locally but hasn't published yet is
*ahead*, not behind — and telling them to "update" would offer to overwrite their
unpublished work.

## Watching specific skills

By default every installed skill is checked, which is what a skill *package manager*
wants. A single-product CLI usually wants the opposite: it ships one companion skill and
cares only about that one, even though the same lock file lists forty others belonging to
other tools.

```js
create_checker({
  name: 'instant-canvas',
  watch: ['happyskillsai/instant-canvas'],   // one, or several
  // ...
})
```

Three things worth knowing:

- **The filter is applied before the registry probe, not at reporting time.** Both give
  the same nudge, but filtering late would send the user's *entire* installed-skill
  inventory to a registry that has no business seeing it. Your CLI only ever asks about
  the skills it owns.
- **Matching is case-insensitive** on the `owner/name` coordinate. Owner casing drifts in
  practice, and an allowlist that missed on a capital letter would go quiet in a way
  indistinguishable from "you're up to date".
- **`watch: []` throws.** An empty allowlist is almost always a config that failed to
  load, and honouring it would produce permanent, confident silence. Omit `watch`
  entirely to watch everything; that's a different instruction and it's spelled
  differently.

A watched skill that isn't installed anywhere appears in `verdict.skills.missing`, never
in `outdated` — "not installed" needs an install prompt, not an update nudge.

`missing` is only ever reported when **every** configured scope reported in. If one
scope's probe failed, "absent from the scopes I heard from" is not "absent everywhere",
and claiming otherwise would tell the user to install something they already have. On
incomplete coverage the field stays empty — same principle as an expired verdict.

> **Known limitation.** If a watched skill *moves coordinates* (owner rename, transfer),
> an exact-match allowlist stops watching it and the nudge goes quiet. This package can't
> detect forwarding generically. If your registry supports it, resolve the current
> coordinate inside `list_installed` before returning.

## Invalidate when the lock changes

A cached verdict describes a specific lock file. The moment that lock changes, the verdict
is a claim you already know is wrong — so for up to a day after an update the CLI would
keep naming skills the user just updated, and after an uninstall it would suggest updating
a skill that's gone.

```js
await write_my_lockfile(root, next)
checker.invalidate(root)      // advisory: never throws, never creates a cache file
```

Put this in the **one** place that writes your lock, not in the N commands that mutate it.
A cross-cutting concern has to sit below all of its call sites, or the sites that forget
it silently do without.

## Checking the CLI itself

Only useful for a globally installed CLI — under `npx` it's always a no-op:

```js
create_checker({
  // ...
  self: { package_name: 'my-cli', current: require('./package.json').version }
})
```

It shares the same cache and refresh clock as the skill check, so the two can't disagree
or double-nudge.

Both fields are validated at construction and a malformed `self` throws. `self.current` is
almost always `require('./package.json').version`, and a typo'd key or a stripped field
would otherwise switch the check off permanently and silently. Omitting `self` is the
supported way to not have one.

## The verdict

`check()` returns `null` when there is nothing to say, or:

```js
{
  skills: {
    outdated: [{
      skill: 'owner/name',
      latest: '2.0.0',
      installs: [                                  // every stale copy, one per scope
        { scope: 'local',  installed: '1.0.0' },
        { scope: 'global', installed: '0.9.0' }
      ]
    }],
    missing:  ['owner/watched-but-not-installed'],
    scopes:   ['local', 'global'],
    coverage: { reported: ['local', 'global'], expected: ['local', 'global'], complete: true }
  },
  self: { update_available: true, current: '1.0.0', latest: '1.2.0' }
}
```

One skill is one entry even when it is stale in several scopes — it is one concern — but
every stale copy survives in `installs`, because **one update run writes one scope**.
Collapsing them would print a command that fixes one copy and leaves the other, so the
nudge returns unchanged next run and reads as though the command did nothing.

### Health vs news

`check()` answers "is there news for the user". `diagnostics()` answers "is the checker
actually seeing everything" — and answers it *regardless* of whether there is news:

```js
checker.diagnostics()
// { coverage: { reported: ['local'], expected: ['local','global'], complete: false },
//   configured_scopes: ['local','global'], cache_path: '…', disabled: false }
```

These are deliberately separate. `check()` returns `null` when there is nothing to report
— which is exactly what a host sees when a scope's adapter throws on every run and
suppresses the `missing` claim permanently. Coverage hanging off the verdict would be
invisible in precisely the case worth noticing. `diagnostics()` schedules nothing.

`format(verdict, opts)` returns ready-to-print lines for the common case — one per thing
the verdict actually reports (self-update, drift, missing). If your CLI has a structured
output contract, emit the verdict object into it instead — but derive **both** faces from
the same verdict, or your human banner and your machine-readable warning will eventually
disagree about the same install.

```js
checker.format(verdict, {
  update_command: 'npx my-cli update',              // prefixes the drift line
  install_skill_command: 'npx my-cli skills add',   // prefixes the missing line
  install_command: 'npm i -g my-cli',               // prefixes the self-update line
  scope_flags: { global: '-g' }                     // appended per scope on the drift line
})
```

`scope_flags` matters when one update run writes one scope: the skills are grouped by the
scope they were found in, and each group gets the flag your CLI uses to address that
scope. Individual renderers (`format_skill_drift`, `format_missing_skills`,
`format_self_update`) are exported too, if you want to place them yourself.

## Options

| Option | Default | |
|---|---|---|
| `name` | *required* | Namespaces the cache file |
| `scopes` | *required* | `[{ id, root }]`; `root` may be a function |
| `list_installed` | *required* | Adapter → installed skills for a scope |
| `check_registry` | *required* | Adapter → current registry state |
| `watch` | *all skills* | Allowlist of `owner/name`; `[]` throws |
| `self` | `null` | `{ package_name, current }` to also check the CLI |
| `ttl_ms` | 24 h | How long before a background refresh is triggered |
| `max_age_ms` | 7 days | Past this, nothing is reported at all |
| `disabled` | `null` | Fn returning a boolean, or an env var name checked for `'1'` |
| `cache_dir` | XDG / `~/.config/<name>` | Override the cache location |
| `timeout_ms` | 5000 | Abort bound on the built-in npm probe |
| `fetch_impl` | `globalThis.fetch` | Injectable fetch, for the built-in npm probe |
| `fetch_latest_version` | `null` | Replace the npm probe entirely: `async (pkg) => '1.2.3'` |
| `now` | `Date.now` | Injectable clock, for tests |

The cache lives at `$XDG_CONFIG_HOME/<name>/drift-check.json`, falling back to
`~/.config/<name>/drift-check.json`. That fallback applies on Windows too, where
`~/.config` is not the native convention — it works, but if you care, pass `cache_dir`
explicitly (e.g. `%APPDATA%`).

### Scope keys and where you resolve `root`

Cache entries are keyed on the **resolved root you hand over**. If you derive that from
the bare working directory, every subdirectory a user happens to run in becomes a separate
cache scope — each paying its own cold start, and each reporting zero installed skills
because there's no lock file down there. Resolve your root by walking up to the project
marker *before* passing it in.

## Prior art

For checking your CLI's own npm version alone,
[`update-notifier`](https://github.com/yeoman/update-notifier) is mature and widely
deployed — use it. This package exists for the *skills* half, which it doesn't cover, and
folds in the self-check only so both share one cache and one schedule.

## Contributing

This package is developed test-first, and the rules are not optional — it ships inside
other people's CLIs from a version that cannot be hot-fixed. See
**[CLAUDE.md](CLAUDE.md)** before changing anything.

```bash
npm run verify   # lint + tests + coverage floor — the gate
npm test         # tests only (Node 18/20/22)
```

Coverage floor is **100% of lines**, enforced. Every change starts with a test that was
watched fail first.

## License

BSD-3-Clause © Nicolas Dao
