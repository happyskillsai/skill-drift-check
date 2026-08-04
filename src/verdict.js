// Deciding what counts as "behind".
//
// The single most important property here: only a REGISTRY ADVANCE is drift. A skill
// the author bumped locally but has not published yet is ahead, not behind, and telling
// them to "update" it would offer to overwrite their unpublished work. This is why the
// comparison runs against the revision recorded at install time and never looks at the
// working tree — a local edit or version bump leaves that recorded revision untouched,
// so it cannot be mistaken for the registry moving.

// `revision` is whatever opaque token the host's registry uses to identify exact
// content — a git commit SHA, a content hash, a build id. When both sides have one it
// is authoritative, because it catches a republish that reused the same version string.
// Version comparison is the fallback for registries (or older lock files) without one.
const registry_advanced = (installed, info) => {
	if (!info) return false
	if (info.unavailable) return false          // auth denied, deleted, rate-limited — not a verdict
	if (!info.latest_version) return false

	if (installed.revision && info.revision) return installed.revision !== info.revision
	if (!installed.version) return false
	return info.latest_version !== installed.version
}

// Builds one scope's stored entry from an installed map + a registry response.
const evaluate_scope = ({ installed, registry, watch }) => {
	const outdated = []
	for (const [skill, data] of Object.entries(installed)) {
		const info = registry ? registry[skill] : null
		if (registry_advanced(data, info))
			outdated.push({ skill, installed: data.version || null, latest: info.latest_version })
	}

	// A watched skill absent from this scope's lock. Reported separately and never as
	// drift: "not installed" needs an install prompt, not an update nudge, and putting
	// the wrong one in front of a user is how they end up running a command that
	// cannot help them.
	const missing = watch ? watch.names.filter(n => !(n in installed) && !Object.keys(installed).some(k => k.toLowerCase() === n.toLowerCase())) : []

	return { outdated, missing }
}

// Merges every scope's entry into the verdict the host renders.
//
// Deduped by skill name for the display list — a skill outdated in both scopes is one
// concern, not two — while `scopes` still records every scope that contributed, so the
// host can tell the user which install to fix.
const merge_scopes = (contributions) => {
	const raw = []
	for (const { scope, entry } of contributions)
		for (const item of entry.outdated || []) raw.push({ ...item, scope })

	const seen = new Set()
	const outdated = []
	for (const item of raw) {
		if (seen.has(item.skill.toLowerCase())) continue
		seen.add(item.skill.toLowerCase())
		outdated.push(item)
	}

	// A watched skill only counts as missing when NO scope has it — installed globally
	// is installed.
	const per_scope_missing = contributions.map(c => new Set((c.entry.missing || []).map(n => n.toLowerCase())))
	const all_missing_names = [...new Set(contributions.flatMap(c => c.entry.missing || []))]
	const missing = per_scope_missing.length
		? all_missing_names.filter(n => per_scope_missing.every(s => s.has(n.toLowerCase())))
		: []

	const scopes = [...new Set(raw.map(i => i.scope))]

	return { outdated, missing, scopes }
}

module.exports = { registry_advanced, evaluate_scope, merge_scopes }
