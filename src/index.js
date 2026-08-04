const path = require('path')
const cache = require('./cache')
const { create_watch, apply_watch } = require('./watch')
const { evaluate_scope, merge_scopes } = require('./verdict')
const { default_fetch_latest, evaluate_self } = require('./self_check')
const { format, format_skill_drift, format_self_update } = require('./format')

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

const resolve_root = (scope) => {
	const root = typeof scope.root === 'function' ? scope.root() : scope.root
	if (!root || typeof root !== 'string')
		throw new TypeError(`skill-drift-check: scope "${scope.id}" resolved to an invalid root.`)
	return path.resolve(root)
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

	const watcher = create_watch(watch)
	const opts = { name, cache_dir, now }

	const is_disabled = () => {
		if (typeof disabled === 'function') return !!disabled()
		if (typeof disabled === 'string') return process.env[disabled] === '1'
		return false
	}

	// Background refresh. NOT awaited, every error swallowed — a drift probe must never
	// break the command it rode in on, and a failed probe must leave the previous
	// verdict untouched so the next run retries rather than reporting a false all-clear.
	const refresh_scope = (scope, root, key) => {
		;(async () => {
			const installed = apply_watch(await list_installed({ id: scope.id, root }), watcher)
			const names = Object.keys(installed)
			if (names.length === 0) {
				cache.write_scope(opts, key, evaluate_scope({ installed, registry: null, watch: watcher }))
				return
			}
			const registry = await check_registry(names, { id: scope.id, root })
			cache.write_scope(opts, key, evaluate_scope({ installed, registry, watch: watcher }))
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

	// Synchronous by contract. Reads the cache, returns the verdict immediately, and
	// fires background refreshes for anything stale. The current command never waits.
	const check = () => {
		if (is_disabled()) return null

		const data = cache.read_raw(opts) || { scopes: {}, self: null }
		const contributions = []

		for (const scope of scopes) {
			const root = resolve_root(scope)
			const key = scope_key(scope, root)
			const entry = (data.scopes || {})[key]
			const age = entry && entry.checked_at ? now() - entry.checked_at : Infinity

			if (age > ttl_ms) refresh_scope(scope, root, key)
			if (age > max_age_ms) continue          // too old to stand for the present
			if (entry) contributions.push({ scope: scope.id, entry })
		}

		let self_verdict = null
		if (self && self.package_name && self.current) {
			const entry = data.self
			const age = entry && entry.checked_at ? now() - entry.checked_at : Infinity
			if (age > ttl_ms) refresh_self()
			if (age <= max_age_ms && entry) self_verdict = evaluate_self(self.current, entry.latest)
		}

		const skills = merge_scopes(contributions)
		const has_skill_news = skills.outdated.length > 0 || skills.missing.length > 0
		const has_self_news = !!(self_verdict && self_verdict.update_available)
		if (!has_skill_news && !has_self_news) return null

		return {
			skills,
			self: self_verdict,
			scope_flags: options.scope_flags || null
		}
	}

	// Call this from whatever writes the lock, right after a successful write. The
	// verdict described the lock that just changed, so it is now a claim already known
	// to be wrong; dropping it makes the next command re-derive rather than repeat it.
	//
	// Put this in the ONE place that writes the lock, not in the N commands that mutate
	// it — a cross-cutting concern must sit below all of its call sites, or the sites
	// that forget it silently do without.
	const invalidate = (root, scope_id) => {
		try {
			const resolved = path.resolve(root)
			const matches = scope_id
				? scopes.filter(s => s.id === scope_id)
				: scopes.filter(s => {
					try { return resolve_root(s) === resolved } catch { return false }
				})
			let dropped = false
			for (const s of matches)
				if (cache.invalidate_scope(opts, scope_key(s, resolved))) dropped = true
			return dropped
		} catch {
			return false
		}
	}

	return {
		check,
		invalidate,
		format: (verdict, fmt_opts) => format(verdict, fmt_opts),
		cache_path: () => cache.cache_path(opts)
	}
}

module.exports = {
	create_checker,
	format,
	format_skill_drift,
	format_self_update,
	DEFAULT_TTL_MS,
	DEFAULT_MAX_AGE_MS
}
