const fs = require('fs')
const path = require('path')

// Passive invalidation, for hosts that do not own the lock writer.
//
// `invalidate()` assumes there is a call site to put it in: the one place that writes the
// lock. Most integrators of this package have no such site. A single-product CLI ships one
// companion skill and some OTHER tool installs it — in the HappySkills ecosystem the lock
// is written by HappySkills, never by the CLI integrating this. Told to hook a writer they
// do not own, integrators hand-roll a detector instead, each one differently.
//
// So: detect the change rather than being told about it. Stamp the lock files a scope's
// verdict was derived from, store that stamp WITH the verdict, and refuse the verdict once
// the stamp stops matching.
//
// Storing the stamp beside the entry it describes — rather than in a side-car file — is
// what makes this free of the trap the hand-rolled version falls into. A side-car has no
// prior value the first time it runs, so the obvious implementation reads "no stamp" as
// "changed" and clears a cache that was just warmed. Here, no entry means nothing to
// compare and nothing to invalidate: the question cannot even be asked.

// An absent file is a STATE, not an error. An uninstall deletes the lock, and that has to
// read as a change — treating it as "no opinion" would leave the last verdict naming
// skills that are gone. Everything here is best-effort by construction: this runs on the
// synchronous read path of a check that must never fail the command it rode in on.
const stamp_one = (file) => {
	try {
		const s = fs.statSync(file)
		// Neither half is sufficient alone. mtime misses two writes inside one filesystem
		// tick, which is coarse enough to matter on some filesystems; size misses a
		// same-length edit, which is exactly what swapping a version string in place is.
		return `${s.mtimeMs}:${s.size}`
	} catch {
		return 'absent'
	}
}

const create_stamper = (invalidate_on) => {
	// Not configured: no passive invalidation, and the host keeps whatever behaviour it
	// had. This is the default because a host that DOES own its lock writer should call
	// `invalidate()` directly — that is exact, where this is inferred.
	if (invalidate_on === undefined || invalidate_on === null) return null

	if (!Array.isArray(invalidate_on))
		throw new TypeError(
			'skill-drift-check: `invalidate_on` must be an array of paths relative to each ' +
			'scope root, or omitted entirely.'
		)

	// The same refusal as `watch: []`, for the same reason: an empty list is almost always
	// a config that failed to load, and honouring it would silently switch off the feature
	// the caller believed they had turned on. Absent and empty are different states.
	if (invalidate_on.length === 0)
		throw new RangeError(
			'skill-drift-check: `invalidate_on` is an empty array. That would watch nothing ' +
			'while looking configured. Omit it entirely, or list at least one path.'
		)

	const bad = invalidate_on.filter(p => typeof p !== 'string' || !p.trim())
	if (bad.length)
		throw new TypeError(
			`skill-drift-check: \`invalidate_on\` contains ${bad.length} entr${bad.length === 1 ? 'y' : 'ies'} ` +
			'that are not non-empty strings.'
		)

	const rels = invalidate_on.map(p => p.trim())

	return {
		// Resolved against the scope root, so one configured path covers every scope: the
		// project lock and the machine-wide lock are the same relative file under two
		// different roots. `path.resolve` lets an absolute entry win, for a lock that does
		// not live under any scope root.
		//
		// The path is folded into the stamp so that changing the configuration also reads
		// as a change — a host that starts watching a second lock should re-probe rather
		// than trust a verdict derived without it.
		of: (root) => rels.map(rel => `${rel}@${stamp_one(path.resolve(root, rel))}`).join('|')
	}
}

module.exports = { create_stamper, stamp_one }
