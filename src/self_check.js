const semver = require('semver')

// The CLI's own update check, sharing this package's cache and scheduler.
//
// Why it lives here rather than deferring to `update-notifier`: a skills+CLI tool has
// TWO things that can fall behind, and they are not independent. Running two probes
// means two caches, two refresh clocks, and two separate banners racing each other on
// the same stderr. Sharing one scheduler means one refresh decision and one combined
// verdict the host renders once.
//
// Do NOT assume this is dead weight under `npx`. It is a genuine no-op only for
// `npx pkg@latest`, which re-resolves the tag every run. A BARE `npx pkg` reuses whatever
// cached install already satisfies the spec, so the first version a user ever ran stays
// pinned indefinitely — and since the running process reports that pinned version,
// comparing it against the registry is the only mechanism that can ever surface it. The
// README said otherwise for one release and would have talked integrators out of the
// half of this package that mattered most to them.

const NPM_REGISTRY = 'https://registry.npmjs.org'

const default_fetch_latest = async (package_name, { fetch_impl, timeout_ms }) => {
	const res = await fetch_impl(`${NPM_REGISTRY}/${encodeURIComponent(package_name)}/latest`, {
		signal: AbortSignal.timeout(timeout_ms)
	})
	if (!res.ok) return null
	const body = await res.json()
	return (body && body.version) || null
}

// Compares a cached "latest" against the running version. Invalid semver on either side
// yields no verdict rather than a guess — a tool with a non-semver version string gets
// silence, not a wrong arrow.
const evaluate_self = (current, latest) => {
	if (!current || !latest) return null
	if (!semver.valid(current) || !semver.valid(latest)) return null
	return { update_available: semver.gt(latest, current), current, latest }
}

module.exports = { default_fetch_latest, evaluate_self, NPM_REGISTRY }
