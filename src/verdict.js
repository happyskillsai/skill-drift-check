const semver = require('semver')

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
	if (!installed.version && !installed.revision) return false

	const from = semver.valid(installed.version)
	const to = semver.valid(info.latest_version)

	// A registry that moved BACKWARDS is not an advance. A yank, an unpublish, or a
	// dist-tag rolled back to an older release would otherwise read as drift, and the
	// user would be told to "update" from 2.0.0 to 1.9.0. This check comes first because
	// it holds even when the revisions differ — a rollback changes the revision too.
	//
	// It is also what protects an author whose adapter sources `version` from disk rather
	// than from the lock: their unpublished local bump reads as "installed is newer",
	// which is ahead, and offering to update would overwrite their work.
	if (from && to && semver.lt(to, from)) return false

	// Revision is authoritative for everything else: it catches a republish that reused
	// the same version string, which no version comparison can see.
	if (installed.revision && info.revision) return installed.revision !== info.revision

	if (!installed.version) return false
	if (from && to) return semver.gt(to, from)

	// Neither side parses as semver — the registry uses some other versioning scheme, so
	// there is no ordering to appeal to and "different" is the best available signal.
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
//
// `total_scopes` is how many scopes were CONFIGURED, which is not always how many
// reported: a scope whose probe failed, or whose entry has aged out, simply is not in
// `contributions`. That distinction only matters for `missing` — see below.
const merge_scopes = (contributions, expected_scope_ids = null) => {
	const raw = []
	for (const { scope, entry } of contributions)
		for (const item of entry.outdated || []) raw.push({ ...item, scope })

	// One skill is one concern even when it is stale in several scopes — but EVERY stale
	// install has to survive into `installs`, because one update run writes one scope.
	// Collapsing to a single scope printed a command that fixed one copy and left the
	// other, so the nudge came back unchanged on the next run and read as though the
	// command had done nothing.
	const by_skill = new Map()
	for (const item of raw) {
		const id = item.skill.toLowerCase()
		if (!by_skill.has(id)) by_skill.set(id, { skill: item.skill, latest: item.latest, installs: [] })
		by_skill.get(id).installs.push({ scope: item.scope, installed: item.installed })
	}
	const outdated = [...by_skill.values()]

	// A watched skill only counts as missing when NO scope has it — installed globally is
	// installed, even when the project does not have it.
	//
	// Which makes this claim only as good as its coverage: "absent from every scope that
	// reported" is NOT "absent from every scope". If the global probe failed, concluding
	// `missing` from the local scope alone would tell the user to install something they
	// already have, on evidence never gathered. Incomplete coverage yields no claim —
	// the same reason a verdict past its age ceiling is withheld rather than guessed at.
	const reported = [...new Set(contributions.map(c => c.scope))]
	const expected = expected_scope_ids || reported
	const complete = reported.length >= expected.length

	const per_scope_missing = contributions.map(c => new Set((c.entry.missing || []).map(n => n.toLowerCase())))
	const all_missing_names = [...new Set(contributions.flatMap(c => c.entry.missing || []))]
	const missing = (complete && per_scope_missing.length)
		? all_missing_names.filter(n => per_scope_missing.every(s => s.has(n.toLowerCase())))
		: []

	// Coverage is reported rather than merely acted on. Suppressing a `missing` claim on
	// partial evidence is right, but doing it invisibly means a host whose global adapter
	// throws every run gets permanent silence with nothing to notice — the same
	// confident-silence failure this package rejects everywhere else. Now it is inspectable.
	const coverage = { reported, expected, complete }
	const scopes = [...new Set(raw.map(i => i.scope))]

	return { outdated, missing, scopes, coverage }
}

module.exports = { registry_advanced, evaluate_scope, merge_scopes }
