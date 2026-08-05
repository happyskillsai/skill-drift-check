const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { create_checker } = require('./index')

const HOUR = 60 * 60 * 1000
const settle = () => new Promise(r => setTimeout(r, 10))

// A checker wired to a temp cache dir and in-memory adapters, so no test touches the
// developer's real cache or the network.
const harness = (overrides = {}) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdc-'))
	const state = {
		installed: { local: {}, global: {} },
		registry: {},
		asked: [],              // every name list check_registry was called with
		clock: Date.now()
	}
	const checker = create_checker({
		name: 'testtool',
		cache_dir: dir,
		now: () => state.clock,
		scopes: [
			{ id: 'local', root: path.join(dir, 'proj') },
			{ id: 'global', root: path.join(dir, 'home') }
		],
		list_installed: async ({ id }) => state.installed[id],
		check_registry: async (names) => { state.asked.push([...names].sort()); return state.registry },
		...overrides
	})
	return { checker, state, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('first run has no cached verdict and returns null without waiting on the network', async () => {
	const h = harness()
	try {
		h.state.installed.local = { 'acme/a': { version: '1.0.0', revision: 'a1' } }
		h.state.registry = { 'acme/a': { latest_version: '2.0.0', revision: 'a2' } }
		assert.strictEqual(h.checker.check(), null, 'cold cache says nothing rather than blocking')
		await settle()
		assert.ok(h.checker.check(), 'the background refresh populated the verdict for the NEXT run')
	} finally { h.cleanup() }
})

test('reports an outdated skill with its scope', async () => {
	const h = harness()
	try {
		h.state.installed.local = { 'acme/a': { version: '1.0.0', revision: 'a1' } }
		h.state.registry = { 'acme/a': { latest_version: '2.0.0', revision: 'a2' } }
		h.checker.check(); await settle()
		const v = h.checker.check()
		assert.strictEqual(v.skills.outdated.length, 1)
		assert.strictEqual(v.skills.outdated[0].skill, 'acme/a')
		assert.deepStrictEqual(v.skills.outdated[0].installs, [{ scope: 'local', installed: '1.0.0' }])
	} finally { h.cleanup() }
})

// ─── The watch allowlist ─────────────────────────────────────────────────────────

test('watch narrows the verdict to the named skill only', async () => {
	const h = harness({ watch: ['cloudlesslabs/instant-canvas'] })
	try {
		h.state.installed.local = {
			'cloudlesslabs/instant-canvas': { version: '1.0.0', revision: 'i1' },
			'acme/unrelated': { version: '1.0.0', revision: 'u1' }
		}
		h.state.registry = {
			'cloudlesslabs/instant-canvas': { latest_version: '1.1.0', revision: 'i2' },
			'acme/unrelated': { latest_version: '9.9.9', revision: 'u2' }
		}
		h.checker.check(); await settle()
		const v = h.checker.check()
		assert.deepStrictEqual(v.skills.outdated.map(o => o.skill), ['cloudlesslabs/instant-canvas'],
			'another tool\'s outdated skill is not this CLI\'s business')
	} finally { h.cleanup() }
})

// The privacy property: filtering happens BEFORE the probe, so a single-product CLI
// never ships the user's whole installed-skill inventory to its registry.
test('watch filters at ENUMERATION — the registry is only asked about watched skills', async () => {
	const h = harness({ watch: ['cloudlesslabs/instant-canvas'] })
	try {
		h.state.installed.local = {
			'cloudlesslabs/instant-canvas': { version: '1.0.0', revision: 'i1' },
			'acme/private-internal-skill': { version: '1.0.0', revision: 'p1' }
		}
		h.checker.check(); await settle()
		assert.ok(h.state.asked.length > 0, 'the registry was probed')
		for (const names of h.state.asked)
			assert.deepStrictEqual(names, ['cloudlesslabs/instant-canvas'],
				'the registry must never learn about skills this CLI does not own')
	} finally { h.cleanup() }
})

test('a watched skill installed in neither scope is reported as missing, not outdated', async () => {
	const h = harness({ watch: ['cloudlesslabs/instant-canvas'] })
	try {
		h.state.installed.local = { 'acme/unrelated': { version: '1.0.0', revision: 'u1' } }
		h.checker.check(); await settle()
		const v = h.checker.check()
		assert.deepStrictEqual(v.skills.outdated, [])
		assert.deepStrictEqual(v.skills.missing, ['cloudlesslabs/instant-canvas'])
	} finally { h.cleanup() }
})

test('a watched skill installed globally is not missing when the project lacks it', async () => {
	const h = harness({ watch: ['cloudlesslabs/instant-canvas'] })
	try {
		h.state.installed.global = { 'cloudlesslabs/instant-canvas': { version: '1.0.0', revision: 'i1' } }
		h.checker.check(); await settle()
		const v = h.checker.check()
		assert.strictEqual(v, null, 'installed globally, up to date, nothing to say')
	} finally { h.cleanup() }
})

test('an empty watch array is rejected at construction', () => {
	assert.throws(() => create_checker({ name: "x", scopes: [{ id: "local", root: "/tmp" }], list_installed: async () => ({}), check_registry: async () => ({}), watch: [] }), /empty array/i)
})

// ─── Staleness ───────────────────────────────────────────────────────────────────

test('a verdict past the max age is withheld; one inside it is still shown', async () => {
	const h = harness()
	try {
		h.state.installed.local = { 'acme/a': { version: '1.0.0', revision: 'a1' } }
		h.state.registry = { 'acme/a': { latest_version: '2.0.0', revision: 'a2' } }
		h.checker.check(); await settle()
		assert.ok(h.checker.check(), 'fresh verdict shows')

		h.state.clock += 36 * HOUR                     // past the 24h TTL, inside the ceiling
		assert.ok(h.checker.check(), 'stale-but-usable still nudges — read-then-refresh is the design')

		h.state.clock += 30 * 24 * HOUR                // now far past the ceiling
		h.state.registry = {}                          // and the registry stops answering usefully
		assert.strictEqual(h.checker.check(), null, 'a month-old unrefreshable verdict is not evidence')
	} finally { h.cleanup() }
})

// ─── Invalidation ────────────────────────────────────────────────────────────────

test('invalidate drops the named scope and leaves the others alone', async () => {
	const h = harness()
	try {
		h.state.installed.local = { 'acme/a': { version: '1.0.0', revision: 'a1' } }
		h.state.installed.global = { 'acme/g': { version: '1.0.0', revision: 'g1' } }
		h.state.registry = {
			'acme/a': { latest_version: '2.0.0', revision: 'a2' },
			'acme/g': { latest_version: '2.0.0', revision: 'g2' }
		}
		h.checker.check(); await settle()
		assert.strictEqual(h.checker.check().skills.outdated.length, 2)

		const dropped = h.checker.invalidate(path.join(h.dir, 'proj'))
		assert.strictEqual(dropped, true)

		const raw = JSON.parse(fs.readFileSync(h.checker.cache_path(), 'utf8'))
		const keys = Object.keys(raw.scopes)
		assert.ok(keys.some(k => k.startsWith('global:')), 'the untouched scope survived')
		assert.ok(!keys.some(k => k.startsWith('local:')), 'the mutated scope was dropped')
	} finally { h.cleanup() }
})

test('invalidate never CREATES a cache file', () => {
	const h = harness()
	try {
		assert.strictEqual(h.checker.invalidate(path.join(h.dir, 'proj')), false)
		assert.strictEqual(fs.existsSync(h.checker.cache_path()), false)
	} finally { h.cleanup() }
})

test('invalidate is silent when handed an unknown root', async () => {
	const h = harness()
	try {
		h.state.installed.local = { 'acme/a': { version: '1.0.0', revision: 'a1' } }
		h.state.registry = { 'acme/a': { latest_version: '2.0.0', revision: 'a2' } }
		h.checker.check(); await settle()
		assert.doesNotThrow(() => h.checker.invalidate('/nowhere/at/all'))
		assert.ok(h.checker.check(), 'an unrelated root did not clobber a live verdict')
	} finally { h.cleanup() }
})

// ─── Passive invalidation (invalidate_on) ────────────────────────────────────────
//
// For the integrator who does NOT own the lock writer — which is most of them — there is
// no call site to put `invalidate()` in. These cover detecting the change instead.

const LOCK = '.agents/skills-lock.json'

// Like `harness`, but the scope directories exist BEFORE the first check so every run
// resolves the same canonical root (on macOS /var/… realpaths to /private/var/…, and a
// directory that appears mid-test would silently change the cache key).
const lock_harness = (overrides = {}) => {
	const h = harness({ invalidate_on: [LOCK], ...overrides })
	for (const id of ['proj', 'home']) fs.mkdirSync(path.join(h.dir, id), { recursive: true })
	h.write_lock = (id, body) => {
		const file = path.join(h.dir, id, LOCK)
		fs.mkdirSync(path.dirname(file), { recursive: true })
		fs.writeFileSync(file, body)
	}
	h.rm_lock = (id) => fs.rmSync(path.join(h.dir, id, LOCK), { force: true })
	return h
}

const drifting = (h) => {
	h.state.installed.local = { 'acme/a': { version: '1.0.0', revision: 'a1' } }
	h.state.registry = { 'acme/a': { latest_version: '2.0.0', revision: 'a2' } }
}

test('invalidate_on drops a cached verdict when the watched lock changes', async () => {
	const h = lock_harness()
	try {
		h.write_lock('proj', '{"skills":{}}')
		drifting(h)
		h.checker.check(); await settle()
		assert.ok(h.checker.check(), 'precondition: a verdict is cached')

		h.write_lock('proj', '{"skills":{"acme/a":{"version":"2.0.0"}}}')
		assert.strictEqual(h.checker.check(), null,
			'the verdict described the lock that just changed, so it is a claim already known to be wrong')
	} finally { h.cleanup() }
})

// THE negative control. Without it, an implementation that invalidates on every run —
// permanently cold, never reporting anything — passes the test above.
test('invalidate_on keeps the cached verdict while the lock is untouched', async () => {
	const h = lock_harness()
	try {
		h.write_lock('proj', '{"skills":{}}')
		drifting(h)
		h.checker.check(); await settle()
		assert.ok(h.checker.check())
		assert.ok(h.checker.check(), 'a second read of an unchanged lock still reports')
		assert.ok(h.checker.check(), 'and a third — the cache is not being dropped every run')
	} finally { h.cleanup() }
})

// And the control proving it is `invalidate_on` doing the work, not something ambient.
test('without invalidate_on, a changed lock does NOT drop the verdict', async () => {
	const h = lock_harness({ invalidate_on: undefined })
	try {
		h.write_lock('proj', '{"skills":{}}')
		drifting(h)
		h.checker.check(); await settle()
		assert.ok(h.checker.check())

		h.write_lock('proj', '{"skills":{"acme/a":{"version":"2.0.0"}}}')
		assert.ok(h.checker.check(), 'unconfigured means the previous behaviour is untouched')
	} finally { h.cleanup() }
})

test('a lock deleted under us invalidates — an uninstall must not keep nudging', async () => {
	const h = lock_harness()
	try {
		h.write_lock('proj', '{"skills":{"acme/a":{"version":"1.0.0"}}}')
		drifting(h)
		h.checker.check(); await settle()
		assert.ok(h.checker.check())

		h.rm_lock('proj')
		assert.strictEqual(h.checker.check(), null)
	} finally { h.cleanup() }
})

test('a lock appearing where there was none invalidates', async () => {
	const h = lock_harness()
	try {
		drifting(h)                                   // no lock file on disk at all yet
		h.checker.check(); await settle()
		assert.ok(h.checker.check(), 'precondition: absent is a stampable state, not an error')

		h.write_lock('proj', '{"skills":{"acme/a":{"version":"1.0.0"}}}')
		assert.strictEqual(h.checker.check(), null, 'a first install is a change like any other')
	} finally { h.cleanup() }
})

// The stamp is taken BEFORE the lock is read, never after the probe returns. A refresh
// reads the lock, waits on a network round-trip, then writes — and an update landing in
// that window would otherwise be stamped as though the probe had seen it, freezing a
// verdict describing a lock nobody has now.
test('a lock that changes mid-probe is not trusted on the next run', async () => {
	let h
	h = lock_harness({
		list_installed: async ({ id }) => {
			if (id === 'local') h.write_lock('proj', '{"skills":{"acme/a":{"version":"9.9.9"}}}')
			return h.state.installed[id]
		}
	})
	try {
		h.write_lock('proj', '{"skills":{}}')
		drifting(h)
		h.checker.check(); await settle()
		assert.strictEqual(h.checker.check(), null,
			'the probe answered about a lock that no longer exists — that answer is dropped, not shown')
	} finally { h.cleanup() }
})

test('only the scope whose lock moved is dropped', async () => {
	const h = lock_harness()
	try {
		h.write_lock('proj', '{"skills":{}}')
		h.write_lock('home', '{"skills":{}}')
		h.state.installed.local = { 'acme/a': { version: '1.0.0', revision: 'a1' } }
		h.state.installed.global = { 'acme/g': { version: '1.0.0', revision: 'g1' } }
		h.state.registry = {
			'acme/a': { latest_version: '2.0.0', revision: 'a2' },
			'acme/g': { latest_version: '2.0.0', revision: 'g2' }
		}
		h.checker.check(); await settle()
		assert.strictEqual(h.checker.check().skills.outdated.length, 2)

		h.write_lock('proj', '{"skills":{"acme/a":{"version":"2.0.0"}}}')
		const v = h.checker.check()
		assert.strictEqual(v.skills.outdated.length, 1, 'the untouched scope still reports')
		assert.strictEqual(v.skills.outdated[0].skill, 'acme/g')
	} finally { h.cleanup() }
})

test('a stamp mismatch refreshes immediately rather than waiting out the ttl', async () => {
	const h = lock_harness()
	try {
		h.write_lock('proj', '{"skills":{}}')
		drifting(h)
		h.checker.check(); await settle()
		assert.ok(h.checker.check())

		h.write_lock('proj', '{"skills":{"acme/a":{"version":"1.0.0"}}}')
		assert.strictEqual(h.checker.check(), null)   // entry withheld, refresh scheduled
		await settle()                                 // ...and the clock has NOT moved
		assert.ok(h.checker.check(), 're-probed on the spot instead of staying dark until the ttl')
	} finally { h.cleanup() }
})

// A scope that cannot vouch for its own lock is a scope that did not report, so the
// `missing` claim it would have supported has to stay suppressed.
test('a stamp mismatch costs that scope its coverage', async () => {
	const h = lock_harness({ watch: ['acme/w'] })
	try {
		h.write_lock('proj', '{"skills":{}}')
		h.write_lock('home', '{"skills":{}}')
		h.checker.check(); await settle()
		assert.deepStrictEqual(h.checker.check().skills.missing, ['acme/w'])

		h.write_lock('proj', '{"skills":{"acme/other":{"version":"1.0.0"}}}')
		assert.strictEqual(h.checker.check(), null, 'absent from the scopes I heard from is not absent everywhere')
		assert.strictEqual(h.checker.diagnostics().coverage.complete, false)
	} finally { h.cleanup() }
})

// The upgrade path every existing install takes: a cache written before stamps existed,
// read by a version that has them. No stamp reads as a mismatch, so the entry is withheld
// and re-probed — which is why this needed no cache version bump, and why nobody's cache
// gets discarded to buy it.
test('a cache entry predating stamps is withheld and re-probed, not trusted', async () => {
	const h = lock_harness()
	try {
		h.write_lock('proj', '{"skills":{}}')
		drifting(h)
		h.checker.check(); await settle()
		assert.ok(h.checker.check(), 'precondition: a stamped entry exists')

		// Rewrite it in the shape the previous version wrote: no `stamp` field at all.
		const file = h.checker.cache_path()
		const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
		for (const k of Object.keys(raw.scopes)) delete raw.scopes[k].stamp
		fs.writeFileSync(file, JSON.stringify(raw))

		assert.strictEqual(h.checker.check(), null, 'an unstamped entry cannot vouch for its own lock')
		await settle()
		assert.ok(h.checker.check(), 'and it heals itself on the very next run')
	} finally { h.cleanup() }
})

test('an empty invalidate_on array is rejected at construction', () => {
	assert.throws(() => create_checker({
		name: 'x', scopes: [{ id: 'local', root: '/tmp' }],
		list_installed: async () => ({}), check_registry: async () => ({}),
		invalidate_on: []
	}), /empty array/i)
})

// ─── Failure handling ────────────────────────────────────────────────────────────

test('an adapter that throws leaves the previous verdict intact and never escapes', async () => {
	let blow_up = false
	const h = harness({ check_registry: async (_names) => { if (blow_up) throw new Error('registry down'); return h.state.registry } })
	try {
		h.state.installed.local = { 'acme/a': { version: '1.0.0', revision: 'a1' } }
		h.state.registry = { 'acme/a': { latest_version: '2.0.0', revision: 'a2' } }
		h.checker.check(); await settle()
		assert.ok(h.checker.check())

		blow_up = true
		h.state.clock += 36 * HOUR
		assert.doesNotThrow(() => h.checker.check(), 'a failing probe must not break the host command')
		await settle()
		assert.ok(h.checker.check(), 'the previous verdict survived rather than being cleared to a false all-clear')
	} finally { h.cleanup() }
})

test('the disabled hook short-circuits to null', async () => {
	let off = false
	const h = harness({ disabled: () => off })
	try {
		h.state.installed.local = { 'acme/a': { version: '1.0.0', revision: 'a1' } }
		h.state.registry = { 'acme/a': { latest_version: '2.0.0', revision: 'a2' } }
		h.checker.check(); await settle()
		assert.ok(h.checker.check())
		off = true
		assert.strictEqual(h.checker.check(), null)
	} finally { h.cleanup() }
})

// ─── Self-update, sharing one cache and one clock ────────────────────────────────

test('the CLI self-check shares the same cache and reports an available update', async () => {
	const h = harness({
		self: { package_name: 'testtool', current: '1.0.0' },
		fetch_latest_version: async () => '1.2.0'
	})
	try {
		h.checker.check(); await settle()
		const v = h.checker.check()
		assert.ok(v.self.update_available)
		assert.strictEqual(v.self.latest, '1.2.0')
		const raw = JSON.parse(fs.readFileSync(h.checker.cache_path(), 'utf8'))
		assert.ok(raw.self, 'self verdict lives in the same file as the skill scopes')
		assert.ok(raw.scopes, 'and did not displace them')
	} finally { h.cleanup() }
})

test('a self-check with no newer version reports nothing', async () => {
	const h = harness({
		self: { package_name: 'testtool', current: '2.0.0' },
		fetch_latest_version: async () => '1.0.0'
	})
	try {
		h.checker.check(); await settle()
		assert.strictEqual(h.checker.check(), null)
	} finally { h.cleanup() }
})

test('a non-semver version yields silence, not a wrong arrow', async () => {
	const h = harness({
		self: { package_name: 'testtool', current: 'nightly-build' },
		fetch_latest_version: async () => '1.0.0'
	})
	try {
		h.checker.check(); await settle()
		assert.strictEqual(h.checker.check(), null)
	} finally { h.cleanup() }
})

// ─── Construction contract ───────────────────────────────────────────────────────

test('construction rejects a missing name, empty scopes, duplicate ids, or non-function adapters', () => {
	const base = {
		name: 'x', scopes: [{ id: 'local', root: '/tmp' }],
		list_installed: async () => ({}), check_registry: async () => ({})
	}
	assert.throws(() => create_checker({ ...base, name: undefined }), /`name` is required/)
	assert.throws(() => create_checker({ ...base, scopes: [] }), /non-empty array/)
	assert.throws(() => create_checker({ ...base, scopes: [{ id: 'a', root: '/t' }, { id: 'a', root: '/u' }] }), /unique/)
	assert.throws(() => create_checker({ ...base, list_installed: 'nope' }), /`list_installed` must be a function/)
	assert.throws(() => create_checker({ ...base, check_registry: null }), /`check_registry` must be a function/)
})
