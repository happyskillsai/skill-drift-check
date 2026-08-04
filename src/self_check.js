const semver = require('semver')

// The CLI's own update check, sharing this package's cache and scheduler.
//
// Why it lives here rather than deferring to `update-notifier`: a skills+CLI tool has
// TWO things that can fall behind, and they are not independent. Running two probes
// means two caches, two refresh clocks, and two separate banners racing each other on
// the same stderr. Sharing one scheduler means one refresh decision and one combined
// verdict the host renders once.
//
// This check only earns its keep for a GLOBALLY installed CLI. Under `npx` the tool is
// always latest by construction, so the host should simply not configure `self`.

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
