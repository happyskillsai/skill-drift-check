const fs = require('fs')
const path = require('path')
const cache = require('./cache')
const { create_watch, apply_watch } = require('./watch')
const { create_stamper } = require('./stamp')
const { evaluate_scope, merge_scopes } = require('./verdict')
const { default_fetch_latest, evaluate_self } = require('./self_check')
const { format, format_skill_drift, format_missing_skills, format_self_update } = require('./format')

const HOUR = 60 * 60 * 1000
const DEFAULT_TTL_MS = 24 * HOUR

// Past this, a verdict stops being reported at all.
//
// The background refresh deliberately leaves the cache untouched when it fails, so a
// host that is offline, has an expired session, or whose registry is down would
// otherwise keep the last verdict on screen indefinitely with no age signal — the CLI
// confidently naming skills whose real state it has not observed in weeks. Past the
// ceiling the refresh still fires; we simply say nothing until one succeeds. Silence is
// honest. A confident month-old claim is not.
const DEFAULT_MAX_AGE_MS = 7 * 24 * HOUR

const DEFAULT_TIMEOUT_MS = 5000

const require_fn = (value, label) => {
	if (typeof value !== 'function')
		throw new TypeError(`skill-drift-check: \`${label}\` must be a function.`)
	return value
}

// One directory must produce one cache key, however it was spelled.
//
// `path.resolve` normalises `.`/`..` and makes a path absolute — it does NOT resolve
// symlinks and does NOT case-fold. So `/Users/me/project` (a symlink) and its physical
// target become two scopes, and `invalidate()`, which keys on the string it is handed,
// misses the entry written under the other spelling. `process.cwd()` returns the physical
// path while `$PWD` and config files carry the logical one, so a host mixing sources hits
// this without doing anything unusual.
//
// realpath is best-effort: the path may not exist yet (a project without a lock file), in
// which case the resolved form is the best available answer.
const canonical_path = (p) => {
	let out = path.resolve(p)
	try {
		out = fs.realpathSync.native ? fs.realpathSync.native(out) : fs.realpathSync(out)
	} catch {
		// Not on disk (yet) — resolved is as canonical as we can get.
	}
	// Windows drive letters are case-insensitive on a filesystem where `c:\` and `C:\`
	// are the same directory but compare unequal as strings.
	if (process.platform === 'win32') out = out.replace(/^([a-zA-Z]):/, (_, d) => d.toUpperCase() + ':')
	return out
}

const resolve_root = (scope) => {
	const root = typeof scope.root === 'function' ? scope.root() : scope.root
	if (!root || typeof root !== 'string')
		throw new TypeError(`skill-drift-check: scope "${scope.id}" resolved to an invalid root.`)
	return canonical_path(root)
}

// One project is one cache scope, however deep the CLI was invoked from — so the key is
// derived from the resolved root the host hands us, never from ambient process state.
// A host that resolves its root from the bare cwd will mint a separate scope for every
// subdirectory a user happens to run in, each with its own cold start; resolve the root
// by walking up to the project marker before handing it over.
const scope_key = (scope, root) => `${scope.id}:${root}`

const create_checker = (options = {}) => {
	const {
		name,
		scopes,
		list_installed,
		check_registry,
		watch,
		invalidate_on = null,
		self = null,
		ttl_ms = DEFAULT_TTL_MS,
		max_age_ms = DEFAULT_MAX_AGE_MS,
		timeout_ms = DEFAULT_TIMEOUT_MS,
		cache_dir = null,
		disabled = null,
		now = () => Date.now(),
		fetch_impl = globalThis.fetch,
		fetch_latest_version = null
	} = options

	if (!name || typeof name !== 'string')
		throw new TypeError('skill-drift-check: `name` is required — it namespaces the cache file.')
	if (!Array.isArray(scopes) || scopes.length === 0)
		throw new TypeError('skill-drift-check: `scopes` must be a non-empty array of { id, root }.')
	for (const s of scopes)
		if (!s || typeof s.id !== 'string' || !s.id) throw new TypeError('skill-drift-check: every scope needs a string `id`.')
	const ids = scopes.map(s => s.id)
	if (new Set(ids).size !== ids.length)
		throw new TypeError('skill-drift-check: scope ids must be unique.')

	require_fn(list_installed, 'list_installed')
	require_fn(check_registry, 'check_registry')

	// `self.current` is nearly always `require('./package.json').version`. A typo'd key, a
	// bundler that strips the field, or a package.json without a version would silently
	// switch the self-check off forever — the same silent config cliff `watch: []` is
	// rejected for. Configuring it wrong should be loud; not configuring it is fine.
	if (self) {
		if (typeof self.package_name !== 'string' || !self.package_name.trim())
			throw new TypeError('skill-drift-check: `self.package_name` must be a non-empty string. Omit `self` entirely to skip the CLI self-check.')
		if (typeof self.current !== 'string' || !self.current.trim())
			throw new TypeError('skill-drift-check: `self.current` must be a non-empty version string (usually require("./package.json").version). Omit `self` entirely to skip the CLI self-check.')
	}

	const watcher = create_watch(watch)
	const stamper = create_stamper(invalidate_on)
	const opts = { name, cache_dir, now }

	const is_disabled = () => {
		if (typeof disabled === 'function') return !!disabled()
		if (typeof disabled === 'string') return process.env[disabled] === '1'
		return false
	}

	// Background refresh. NOT awaited, every error swallowed — a drift probe must never
	// break the command it rode in on, and a failed probe must leave the previous
	// verdict untouched so the next run retries rather than reporting a false all-clear.
	// Bumped by `invalidate`. A refresh reads the lock at dispatch time and writes its
	// answer back after a network round-trip; an update that lands in between would
	// otherwise be undone by that in-flight write, resurrecting the exact verdict the
	// user just fixed. And this is the LIKELY path, not an exotic one — a stale entry is
	// what triggered the update, so a refresh is usually in flight while it runs.
	const generations = new Map()
	const generation_of = (key) => generations.get(key) || 0

	const refresh_scope = (scope, root, key) => {
		;(async () => {
			const started_at = generation_of(key)

			// Stamped BEFORE the lock is read, never after the probe returns. This function
			// reads the lock, waits on a network round-trip, then writes — and an update
			// landing inside that window would otherwise be stamped as though the probe had
			// seen it, freezing a verdict describing a lock nobody has any more. Stamping
			// early costs at worst one redundant refresh; stamping late costs correctness.
			const stamp = stamper ? stamper.of(root) : null

			const installed = apply_watch(await list_installed({ id: scope.id, root }), watcher)
			const names = Object.keys(installed)

			let registry = null
			if (names.length > 0) {
				// The host's adapter gets the same bound the package applies to its own
				// npm probe. Without a signal to hand to fetch, a slow registry keeps a
				// live handle open and the user's process cannot exit until it settles —
				// the check would stop costing latency and start costing wall-clock.
				const controller = new AbortController()
				const timer = setTimeout(() => controller.abort(), timeout_ms)
				if (timer.unref) timer.unref()
				try {
					registry = await check_registry(names, { id: scope.id, root, signal: controller.signal })
				} finally { clearTimeout(timer) }
			}

			// The lock changed under us while we were asking. Our answer describes a state
			// that no longer exists — drop it rather than write it.
			if (generation_of(key) !== started_at) return

			cache.write_scope(opts, key, { ...evaluate_scope({ installed, registry, watch: watcher }), stamp })
		})().catch(() => {})
	}

	const refresh_self = () => {
		;(async () => {
			const fetcher = fetch_latest_version
				? () => fetch_latest_version(self.package_name)
				: () => default_fetch_latest(self.package_name, { fetch_impl, timeout_ms })
			const latest = await fetcher()
			if (latest) cache.write_self(opts, latest)
		})().catch(() => {})
	}

	// Reads every scope's cached entry and, when `refresh` is set, schedules the stale
	// ones. Shared by `check` and `diagnostics` so the two can never disagree about what
	// the cache currently holds.
	//
	// Per-scope try/catch, because `check` is the one function every host calls on every
	// command. A scope whose root cannot be resolved — a project-root finder returning
	// null outside a project, which for a globally installed CLI is the normal case, not
	// the edge — must cost that scope's verdict and nothing else. A drift probe that takes
	// down `mycli --help` has done far more damage than the staleness it was reporting.
	const read_scopes = ({ refresh }) => {
		const data = cache.read_raw(opts) || { scopes: {}, self: null }
		const contributions = []
		// Reachable, not configured: an unresolvable scope is not evidence withheld, it is
		// a scope that does not apply right now (no project → no project lock).
		const reachable_ids = []

		for (const scope of scopes) {
			try {
				const root = resolve_root(scope)
				const key = scope_key(scope, root)
				const entry = (data.scopes || {})[key]
				const age = entry && entry.checked_at ? now() - entry.checked_at : Infinity

				reachable_ids.push(scope.id)

				// The lock this entry was derived from has changed since. The entry is not
				// merely old, it is a claim already known to be wrong — it would name skills
				// the user just updated, or offer to update one they just removed. Withheld
				// AND re-probed on the spot, because waiting out the ttl would leave the host
				// silent for up to a day at the exact moment its answer changed.
				//
				// Costs a `stat` per configured path per scope on a synchronous path every
				// host command runs. That is the price of the whole feature, and it is only
				// paid by hosts that asked for it.
				const stale_lock = !!(stamper && entry && entry.stamp !== stamper.of(root))

				if (refresh && (stale_lock || age > ttl_ms)) refresh_scope(scope, root, key)
				if (stale_lock) continue
				if (age > max_age_ms) continue          // too old to stand for the present
				if (entry) contributions.push({ scope: scope.id, entry })
			} catch {
				// This scope contributes nothing this run; the others still report.
			}
		}
		return { data, contributions, reachable_ids }
	}

	// Synchronous by contract. Reads the cache, returns the verdict immediately, and
	// fires background refreshes for anything stale. The current command never waits.
	const check = () => {
		if (is_disabled()) return null

		const { data, contributions, reachable_ids } = read_scopes({ refresh: true })

		let self_verdict = null
		if (self) {
			const entry = data.self
			const age = entry && entry.checked_at ? now() - entry.checked_at : Infinity
			if (age > ttl_ms) refresh_self()
			if (age <= max_age_ms && entry) self_verdict = evaluate_self(self.current, entry.latest)
		}

		const skills = merge_scopes(contributions, reachable_ids)
		const has_skill_news = skills.outdated.length > 0 || skills.missing.length > 0
		const has_self_news = !!(self_verdict && self_verdict.update_available)
		if (!has_skill_news && !has_self_news) return null

		return { skills, self: self_verdict }
	}

	// Health of the checker itself, as opposed to news for the user.
	//
	// These are two different questions and conflating them hides the worse one: `check()`
	// returns null when there is nothing to report, which is exactly what a host sees when
	// a scope's adapter throws on every run and suppresses the claim permanently. Coverage
	// hung off the verdict would be invisible in precisely the case worth noticing. This
	// answers regardless, and schedules nothing.
	const diagnostics = () => {
		const { contributions, reachable_ids } = read_scopes({ refresh: false })
		const { coverage } = merge_scopes(contributions, reachable_ids)
		return {
			coverage,
			configured_scopes: scopes.map(s => s.id),
			cache_path: cache.cache_path(opts),
			disabled: is_disabled()
		}
	}

	// Call this from whatever writes the lock, right after a successful write. The
	// verdict described the lock that just changed, so it is now a claim already known
	// to be wrong; dropping it makes the next command re-derive rather than repeat it.
	//
	// Put this in the ONE place that writes the lock, not in the N commands that mutate
	// it — a cross-cutting concern must sit below all of its call sites, or the sites
	// that forget it silently do without.
	// Drops the entry for the root it is GIVEN — it deliberately does not re-resolve the
	// configured scopes to find a match first. Scope roots are routinely functions of the
	// working directory (this package tells hosts to walk up from cwd), so a process that
	// moved between the check and the write would resolve to a different root, match
	// nothing, and leave the stale entry in place: the exact failure invalidation exists
	// to prevent, happening silently.
	//
	// Clearing `<id>:<root>` for every scope id is safe — a key that was never written is
	// a no-op — and it costs one map lookup per scope.
	const invalidate = (root, scope_id) => {
		try {
			const resolved = canonical_path(root)
			const targets = scope_id ? scopes.filter(s => s.id === scope_id) : scopes
			let dropped = false
			for (const s of targets) {
				const key = scope_key(s, resolved)
				// Bump BEFORE deleting, so a refresh that is mid-flight right now cannot
				// write its pre-update answer back after we clear the entry.
				generations.set(key, generation_of(key) + 1)
				if (cache.invalidate_scope(opts, key)) dropped = true
			}
			return dropped
		} catch {
			return false
		}
	}

	return {
		check,
		diagnostics,
		invalidate,
		format: (verdict, fmt_opts) => format(verdict, fmt_opts),
		cache_path: () => cache.cache_path(opts)
	}
}

module.exports = {
	create_checker,
	format,
	format_skill_drift,
	format_missing_skills,
	format_self_update,
	DEFAULT_TTL_MS,
	DEFAULT_MAX_AGE_MS
}
