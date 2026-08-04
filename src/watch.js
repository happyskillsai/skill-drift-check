// The optional watch allowlist.
//
// By default a checker reports on EVERY skill it finds installed — that is what a
// skill package manager wants. A single-product CLI wants the opposite: Instant Canvas
// ships one companion skill and cares only about that one, even though the very same
// lock file lists forty others belonging to other tools.
//
// The allowlist is applied at ENUMERATION, before the registry probe, not at reporting
// time. Both produce the same nudge, but filtering late would send the user's entire
// installed-skill inventory to a registry that has no business seeing it. A CLI should
// only ever ask about the skills it owns.

// Skill coordinates are compared case-insensitively. Owner casing drifts in practice —
// a registry that treats `CloudlessLabs/x` and `cloudlesslabs/x` as one skill will hand
// back either spelling — and an allowlist that missed because of a capital letter would
// go silent in a way indistinguishable from "you are up to date".
const normalise = (name) => String(name).trim().toLowerCase()

const create_watch = (watch) => {
	// Not configured: watch everything. This is the package-manager default.
	if (watch === undefined || watch === null) return null

	if (!Array.isArray(watch))
		throw new TypeError(
			'skill-drift-check: `watch` must be an array of "owner/name" strings, ' +
			'or omitted entirely to watch every installed skill.'
		)

	// An EMPTY allowlist is not "watch everything" and it is not "watch nothing on
	// purpose" — it is almost always a config that failed to load, and honouring it
	// would produce permanent, confident silence that looks exactly like a clean bill
	// of health. Absent and empty are different states and the caller acts differently
	// on each, so refuse to conflate them.
	if (watch.length === 0)
		throw new RangeError(
			'skill-drift-check: `watch` is an empty array. That would silently disable ' +
			'every check. Omit `watch` to watch all installed skills, or list at least one skill.'
		)

	const bad = watch.filter(n => typeof n !== 'string' || !n.trim())
	if (bad.length)
		throw new TypeError(
			`skill-drift-check: \`watch\` contains ${bad.length} entr${bad.length === 1 ? 'y' : 'ies'} ` +
			'that are not non-empty strings.'
		)

	const set = new Set(watch.map(normalise))

	return {
		// Original spellings, kept for reporting a watched-but-missing skill back to the
		// host in the casing the host configured rather than our normalised form.
		names: watch.map(n => n.trim()),
		has: (name) => set.has(normalise(name))
	}
}

// Narrows an installed-skill map to the allowlist. `null` watch means no narrowing.
const apply_watch = (installed, watch) => {
	const entries = Object.entries(installed || {}).filter(([, data]) => data && typeof data === 'object')
	if (!watch) return Object.fromEntries(entries)
	return Object.fromEntries(entries.filter(([name]) => watch.has(name)))
}

module.exports = { create_watch, apply_watch, normalise }
