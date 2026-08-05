const os = require('os')
const fs = require('fs')
const path = require('path')

// The verdict store.
//
// Everything shown to the user is read from here SYNCHRONOUSLY, so a check never adds
// latency to the command it rode in on. A stale entry triggers a background refresh
// whose result is used on the NEXT run. That means the displayed verdict is always
// slightly behind — by design — which is exactly why the entries carry `checked_at` and
// why `read` refuses to hand back one that has aged past the caller's ceiling.
//
// Shape:
//   { version: 1,
//     scopes: { "<scope key>": { outdated: [...], missing: [...], checked_at: <ms>,
//                                stamp: "<lock fingerprint>" | null } },
//     self:   { latest: "1.2.3", checked_at: <ms> } }
//
// `stamp` records the state of the files named by `invalidate_on` at the moment the entry
// was derived, so a lock written by somebody else can be noticed on the next read. It is
// deliberately NOT a cache version bump: an entry from before it existed has no stamp,
// which reads as a mismatch, which withholds that entry and re-probes. Self-healing at a
// cost of one refresh — where bumping the version would discard every user's whole cache
// to buy exactly the same outcome.

const CACHE_VERSION = 1

const cache_path = ({ name, cache_dir }) => {
	if (cache_dir) return path.join(cache_dir, `${name}-drift-check.json`)
	// The XDG spec says a RELATIVE XDG_CONFIG_HOME must be ignored. Honouring one would
	// resolve the cache against the working directory, giving every directory the user
	// runs from its own cache — so every run is a cold start and no verdict is ever shown
	// twice. Silent, permanent non-reporting from one stray env var.
	const xdg = process.env.XDG_CONFIG_HOME
	const base = (xdg && path.isAbsolute(xdg))
		? path.join(xdg, name)
		: path.join(os.homedir(), '.config', name)
	return path.join(base, 'drift-check.json')
}

// A corrupt or unreadable cache is treated as absent. That conflation is safe HERE and
// nowhere else in this package: the cache holds no user intent, only a re-derivable
// observation, so losing it costs one background refresh. (Contrast `watch`, where
// absent-vs-empty genuinely changes behaviour and is therefore never conflated.)
const read_raw = (opts) => {
	try {
		const data = JSON.parse(fs.readFileSync(cache_path(opts), 'utf8'))
		if (!data || typeof data !== 'object' || data.version !== CACHE_VERSION) return null
		return data
	} catch {
		return null
	}
}

const write_raw = (opts, data) => {
	try {
		const file = cache_path(opts)
		fs.mkdirSync(path.dirname(file), { recursive: true })
		fs.writeFileSync(file, JSON.stringify(data), 'utf8')
	} catch {
		// A cache we cannot persist must never fail the command that triggered it.
	}
}

const empty = () => ({ version: CACHE_VERSION, scopes: {}, self: null })

const write_scope = (opts, key, entry) => {
	const data = read_raw(opts) || empty()
	data.scopes = data.scopes || {}
	data.scopes[key] = { ...entry, checked_at: opts.now() }
	write_raw(opts, data)
}

const write_self = (opts, latest) => {
	const data = read_raw(opts) || empty()
	data.self = { latest, checked_at: opts.now() }
	write_raw(opts, data)
}

// Drops a scope's entry — called when the lock that entry describes has changed.
//
// Deleting beats marking-stale: the read path deliberately shows a stale entry while
// refreshing it, so "stale" would still display the answer we just learned was wrong.
// Absent means "we genuinely do not know yet", which is the truth right after a write.
//
// Never creates the file, and swallows everything. This runs inside somebody else's
// lock-write path; it is advisory and must not be able to fail it.
// No try/catch here on purpose: `read_raw` and `write_raw` each swallow their own
// failures, so nothing between them can throw. A wrapper catch would be unreachable
// code that reads as protection — worse than no protection, because it invites the
// next editor to assume a safety net that never fires.
const invalidate_scope = (opts, key) => {
	const data = read_raw(opts)
	if (!data || !data.scopes || !(key in data.scopes)) return false
	delete data.scopes[key]
	write_raw(opts, data)
	return true
}

module.exports = { cache_path, read_raw, write_scope, write_self, invalidate_scope, CACHE_VERSION }
