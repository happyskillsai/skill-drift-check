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
