// Findings from the post-build scrutiny pass. Each test here reproduced a real defect
// before it was fixed; they stay as durable guards because all three are recurring
// classes rather than one-off slips.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { create_checker, format } = require('./index')

const settle = () => new Promise(r => setTimeout(r, 10))
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sdc-scrut-'))

// ─── FINDING 1 ───────────────────────────────────────────────────────────────────
// `missing` was computed from the scopes that HAPPENED to have a usable cache entry,
// not from every configured scope. A scope whose refresh failed simply drops out of the
// contribution list, so "absent from every scope I heard from" was silently treated as
// "absent from every scope". A skill installed globally would be reported missing
// whenever the global probe failed — telling the user to install something they already
// have, on the strength of evidence the checker never actually gathered.
test('a watched skill is NOT reported missing when a scope failed to report', async () => {
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'f1',
			cache_dir: dir,
			scopes: [{ id: 'local', root: path.join(dir, 'proj') }, { id: 'global', root: path.join(dir, 'home') }],
			watch: ['acme/watched'],
			// The local scope is healthy and does not have the skill.
			// The global scope — which DOES have it — cannot be read this run.
			list_installed: async ({ id }) => {
				if (id === 'global') throw new Error('global lock unreadable right now')
				return {}
			},
			check_registry: async () => ({})
		})
		checker.check(); await settle()
		const v = checker.check()
		const missing = v ? v.skills.missing : []
		assert.deepStrictEqual(missing, [],
			'only one of two scopes reported — that is not enough evidence to claim the skill is installed nowhere')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a watched skill IS reported missing once every scope has reported', async () => {
	// The counterpart: the feature must still work when the evidence really is complete.
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'f1b',
			cache_dir: dir,
			scopes: [{ id: 'local', root: path.join(dir, 'proj') }, { id: 'global', root: path.join(dir, 'home') }],
			watch: ['acme/watched'],
			list_installed: async () => ({}),
			check_registry: async () => ({})
		})
		checker.check(); await settle()
		assert.deepStrictEqual(checker.check().skills.missing, ['acme/watched'])
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── FINDING 2 ───────────────────────────────────────────────────────────────────
// `invalidate(root)` matched by re-resolving every scope's root AT INVALIDATION TIME and
// comparing. Scope roots are commonly functions of the working directory — the README
// itself tells hosts to walk up from cwd — so if cwd moved between the check and the
// write, no scope matched and the entry was silently left in place. That is precisely
// the stale nudge invalidation exists to prevent, failing silently.
test('invalidate drops the entry for the root it is GIVEN, not the root cwd resolves to now', async () => {
	const dir = tmp()
	try {
		const project_a = path.join(dir, 'a')
		const project_b = path.join(dir, 'b')
		let current = project_a                     // stands in for the host's cwd-derived root

		const checker = create_checker({
			name: 'f2',
			cache_dir: dir,
			scopes: [{ id: 'local', root: () => current }],
			list_installed: async () => ({ 'acme/a': { version: '1.0.0', revision: 'r1' } }),
			check_registry: async () => ({ 'acme/a': { latest_version: '2.0.0', revision: 'r2' } })
		})

		checker.check(); await settle()
		assert.strictEqual(checker.check().skills.outdated.length, 1, 'verdict cached against project A')

		current = project_b                          // the process moved on
		checker.invalidate(project_a)                // ...but we are invalidating project A's lock

		current = project_a                          // look again from A
		const after = checker.check()
		assert.strictEqual(after, null,
			'the verdict for the root we invalidated must be gone, regardless of where the process is standing now')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── FINDING 3 ───────────────────────────────────────────────────────────────────
// `check()` returns a verdict when a watched skill is missing, but `format()` had no
// renderer for `missing` — so the documented "if (verdict) print(format(verdict))" host
// pattern printed an empty array. A verdict that renders to nothing is worse than no
// verdict: the checker reports news and the user is told nothing.
test('a missing-only verdict renders to at least one line', () => {
	const verdict = { skills: { outdated: [], missing: ['cloudlesslabs/instant-canvas'], scopes: [] }, self: null }
	const lines = format(verdict, { install_skill_command: 'npx instant-canvas skills install' })
	assert.ok(lines.length > 0, 'a verdict that renders to nothing silently swallows real news')
	assert.match(lines.join('\n'), /cloudlesslabs\/instant-canvas/)
})

test('a missing skill is described as not installed, never as out of date', () => {
	const verdict = { skills: { outdated: [], missing: ['acme/x'], scopes: [] }, self: null }
	const text = format(verdict).join('\n')
	assert.doesNotMatch(text, /behind the registry|out of date|update/i,
		'"not installed" needs an install prompt — an update nudge cannot help the user')
})

// ─── FINDING 4 (cold reader) ─────────────────────────────────────────────────────
// check() was the ONE function with no defensive boundary. Every refresh path swallows,
// invalidate has try/catch, every cache op swallows — but the function every host calls
// on every command re-threw. The README's own quick start (`root: () => find_project_root()`)
// is the trigger: a project-root finder returns null when the user is not inside a
// project, which for a globally installed CLI is the common case, not the edge.
test('check() never throws when a scope root resolves falsy', () => {
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'f4', cache_dir: dir,
			scopes: [{ id: 'local', root: () => null }, { id: 'global', root: path.join(dir, 'home') }],
			list_installed: async () => ({}), check_registry: async () => ({})
		})
		assert.doesNotThrow(() => checker.check(), 'a drift probe must never break the command it rode in on')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('check() never throws when a scope root function itself throws', () => {
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'f4b', cache_dir: dir,
			scopes: [{ id: 'local', root: () => { throw new Error('cannot resolve') } }],
			list_installed: async () => ({}), check_registry: async () => ({})
		})
		assert.doesNotThrow(() => checker.check())
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── FINDING 5 (cold reader) ─────────────────────────────────────────────────────
// The refresh fired at dispatch snapshots the lock, then writes its verdict back AFTER
// the network round-trip. invalidate() deletes the entry synchronously in between, so
// the in-flight write resurrects the pre-update verdict. This fires on the MOST likely
// path — a stale entry is what triggered the update in the first place, so a refresh is
// nearly always in flight during an update command.
test('an in-flight refresh cannot resurrect a verdict invalidated while it was running', async () => {
	const dir = tmp()
	try {
		let release
		const gate = new Promise(r => { release = r })
		const checker = create_checker({
			name: 'f5', cache_dir: dir,
			scopes: [{ id: 'local', root: path.join(dir, 'proj') }],
			list_installed: async () => ({ 'acme/a': { version: '1.0.0', revision: 'r1' } }),
			check_registry: async () => { await gate; return { 'acme/a': { latest_version: '2.0.0', revision: 'r2' } } }
		})
		checker.check()                       // dispatch: fires the refresh, which now blocks
		checker.invalidate(path.join(dir, 'proj'))   // the command updates the lock and invalidates
		release()                             // the probe finally comes back with its stale snapshot
		await settle()
		assert.strictEqual(checker.check(), null,
			'the update already happened — a probe that started before it must not write its answer')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── FINDING 6 (cold reader) ─────────────────────────────────────────────────────
// The version fallback was string inequality, not an advance test. A yank or a dist-tag
// rollback therefore reads as drift and the user is told to "update" backwards.
test('a registry that moved BACKWARDS is not reported as drift', () => {
	const { registry_advanced } = require('./verdict')
	assert.strictEqual(registry_advanced({ version: '2.0.0' }, { latest_version: '1.9.0' }), false,
		'1.9.0 is not an advance on 2.0.0 — "different" is not "newer"')
	assert.strictEqual(registry_advanced({ version: '1.0.0' }, { latest_version: '1.1.0' }), true)
})

test('a version-only adapter reading an ahead skill from disk is not told to downgrade', () => {
	const { registry_advanced } = require('./verdict')
	// An adapter that sources `version` from disk rather than the lock is entirely
	// reasonable given the documented contract; the author has bumped to 2.0.0 locally
	// and not published. Offering to "update" to 1.0.0 would overwrite their work.
	assert.strictEqual(registry_advanced({ version: '2.0.0' }, { latest_version: '1.0.0' }), false)
})

// ─── FINDING 9 (cold reader) ─────────────────────────────────────────────────────
// The XDG spec says a RELATIVE XDG_CONFIG_HOME must be ignored. Honouring it gives every
// working directory its own cache, so every run is a cold start and no verdict is ever
// shown twice — silent, permanent non-reporting.
test('a relative XDG_CONFIG_HOME is ignored rather than producing a per-directory cache', () => {
	const saved = process.env.XDG_CONFIG_HOME
	try {
		process.env.XDG_CONFIG_HOME = '.config'
		const checker = create_checker({
			name: 'f9', scopes: [{ id: 'local', root: '/tmp' }],
			list_installed: async () => ({}), check_registry: async () => ({})
		})
		assert.ok(path.isAbsolute(checker.cache_path()), `cache path must be absolute, got ${checker.cache_path()}`)
	} finally {
		if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved
	}
})

// ─── FINDING 2 (cold reader) ─────────────────────────────────────────────────────
// The host's registry adapter had no bound and no injection point for one: the package
// bounds its OWN npm fetch but handed check_registry nothing. A slow adapter keeps a
// live libuv handle open and the user's process cannot exit until it settles.
test('check_registry is handed an AbortSignal so the host can bound its own probe', async () => {
	const dir = tmp()
	let seen = null
	try {
		const checker = create_checker({
			name: 'f2', cache_dir: dir, timeout_ms: 50,
			scopes: [{ id: 'local', root: path.join(dir, 'proj') }],
			list_installed: async () => ({ 'acme/a': { version: '1.0.0', revision: 'r1' } }),
			check_registry: async (names, ctx) => { seen = ctx; return {} }
		})
		checker.check(); await settle()
		assert.ok(seen, 'the adapter received a context object')
		assert.ok(seen.signal instanceof AbortSignal, 'and it carries a signal it can pass to fetch')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── FINDING 7 (cold reader) ─────────────────────────────────────────────────────
// A malformed `self` made the enabling condition false and switched the CLI self-check
// off permanently and silently — the same config cliff `watch: []` is rejected for.
test('a malformed `self` is rejected loudly rather than silently disabling the self-check', () => {
	const base = {
		name: 'f7', scopes: [{ id: 'local', root: '/tmp' }],
		list_installed: async () => ({}), check_registry: async () => ({})
	}
	assert.throws(() => create_checker({ ...base, self: { package_name: 'x', current: undefined } }), /self\.current/)
	assert.throws(() => create_checker({ ...base, self: { current: '1.0.0' } }), /self\.package_name/)
	assert.doesNotThrow(() => create_checker({ ...base }), 'omitting self entirely is a legitimate choice')
})

// ─── FINDING 6 (cold reader) ─────────────────────────────────────────────────────
// A skill stale in BOTH scopes was deduped down to the first one, so the printed command
// addressed a single install. The user ran it, it succeeded, and the next run re-emitted
// the same nudge — reading as though the command had done nothing.
test('a skill outdated in both scopes yields a command for EACH scope', async () => {
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'f6', cache_dir: dir,
			scopes: [{ id: 'local', root: path.join(dir, 'proj') }, { id: 'global', root: path.join(dir, 'home') }],
			list_installed: async () => ({ 'acme/a': { version: '1.0.0', revision: 'r1' } }),
			check_registry: async () => ({ 'acme/a': { latest_version: '2.0.0', revision: 'r2' } })
		})
		checker.check(); await settle()
		const v = checker.check()

		assert.strictEqual(v.skills.outdated.length, 1, 'one skill is still one concern')
		assert.deepStrictEqual(v.skills.outdated[0].installs.map(i => i.scope).sort(), ['global', 'local'],
			'but both stale copies survive the dedupe')

		const line = checker.format(v, { update_command: 'mycli update', scope_flags: { global: '-g' } })[0]
		const cmds = line.split('Run: ')[1].split('  &&  ').map(c => c.trim()).sort()
		assert.deepStrictEqual(cmds, ['mycli update acme/a', 'mycli update acme/a -g'],
			'both stale copies get their own command, and the global one carries its flag')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── FINDING 8 (cold reader) ─────────────────────────────────────────────────────
// Scope keys were raw resolved strings. path.resolve canonicalises neither symlinks nor
// Windows drive-letter case, so two spellings of one directory became two cache scopes
// and invalidate() — keyed on the string it was handed — missed the other spelling.
test('a symlinked root and its physical target are ONE cache scope', async () => {
	const dir = fs.realpathSync(tmp())
	try {
		const real = path.join(dir, 'real-project')
		const link = path.join(dir, 'linked-project')
		fs.mkdirSync(real)
		fs.symlinkSync(real, link)

		const make = (root) => create_checker({
			name: 'f8', cache_dir: dir, scopes: [{ id: 'local', root }],
			list_installed: async () => ({ 'acme/a': { version: '1.0.0', revision: 'r1' } }),
			check_registry: async () => ({ 'acme/a': { latest_version: '2.0.0', revision: 'r2' } })
		})

		const via_link = make(link)
		via_link.check(); await settle()
		assert.ok(via_link.check(), 'verdict cached via the symlink spelling')

		// A second checker reaching the same directory by its physical path must see the
		// same entry, and invalidating there must clear the one written via the symlink.
		const via_real = make(real)
		assert.ok(via_real.check(), 'the physical spelling reads the SAME scope, not a fresh one')
		assert.strictEqual(via_real.invalidate(real), true, 'and invalidating it finds the entry')
		assert.strictEqual(via_link.check(), null, 'so the symlink spelling now sees it gone too')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── FINDING 5 hardening (cold reader) ───────────────────────────────────────────
// Suppressing `missing` on partial evidence is correct, but doing it invisibly means a
// host whose global adapter throws on every run gets permanent silence with nothing to
// notice. Coverage is now inspectable so the suppression can be detected.
test('coverage reports which scopes actually reported, so suppression is detectable', async () => {
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'f5b', cache_dir: dir,
			scopes: [{ id: 'local', root: path.join(dir, 'proj') }, { id: 'global', root: path.join(dir, 'home') }],
			watch: ['acme/watched'],
			list_installed: async ({ id }) => { if (id === 'global') throw new Error('ENOENT'); return {} },
			check_registry: async () => ({})
		})
		checker.check(); await settle()
		assert.strictEqual(checker.check(), null, 'no news for the user — which is exactly when this must still be inspectable')
		const cov = checker.diagnostics().coverage
		assert.ok(cov, 'diagnostics() answers regardless of whether there is news')
		assert.strictEqual(cov.complete, false, 'and states plainly that the evidence is partial')
		assert.deepStrictEqual(cov.reported, ['local'])
		assert.deepStrictEqual(cov.expected.sort(), ['global', 'local'])
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
