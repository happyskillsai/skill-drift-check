# skill-drift-check

Passive drift detection for AI agent skills installed alongside a CLI.

Your CLI updates itself. Your skills don't — and that asymmetry is structural, not an
oversight. A CLI run through `npx` is always latest by construction. The skills it
installs are **pinned on disk on purpose**, so they sit exactly where they were installed
until somebody deliberately updates them. Weeks later the user is running current tooling
against stale expertise, and nothing anywhere says so.

This package is the missing half: it tells the user their installed skills have fallen
behind, without ever making them wait for the answer.

```bash
npm install skill-drift-check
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
const { create_checker } = require('skill-drift-check')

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

**`check_registry(names, scope)`** → what the registry currently has:

```js
{ 'owner/name': { latest_version: '2.0.0', revision: 'def456', unavailable: false } }
```

Set `unavailable: true` for anything you couldn't answer for — auth denied, deleted,
rate-limited. It is treated as *no verdict*, never as "up to date".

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
  watch: ['cloudlesslabs/instant-canvas'],   // one, or several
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

## The verdict

`check()` returns `null` when there is nothing to say, or:

```js
{
  skills: {
    outdated: [{ skill: 'owner/name', installed: '1.0.0', latest: '2.0.0', scope: 'local' }],
    missing:  ['owner/watched-but-not-installed'],
    scopes:   ['local', 'global']
  },
  self: { update_available: true, current: '1.0.0', latest: '1.2.0' }
}
```

`format(verdict)` returns ready-to-print lines for the common case. If your CLI has a
structured output contract, emit the verdict object into it instead — but derive **both**
faces from the same verdict, or your human banner and your machine-readable warning will
eventually disagree about the same install.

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
| `now` | `Date.now` | Injectable clock, for tests |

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

## License

BSD-3-Clause © Nicolas Dao
