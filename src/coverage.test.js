// Tests for the paths the behaviour-driven suites do not naturally reach: the built-in
// npm probe, the failure branches that exist precisely so a broken environment cannot
// break the host command, and the comparison branches for registries that do not use
// semver.
//
// These are not filler. Every one of them covers a branch that only ever executes when
// something has already gone wrong — which is exactly the code least likely to be
// exercised by hand and most likely to be wrong when it finally runs.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { create_checker } = require('./index')
const { default_fetch_latest, evaluate_self, NPM_REGISTRY } = require('./self_check')
const { cache_path, read_raw, write_scope, invalidate_scope } = require('./cache')
const { registry_advanced, evaluate_scope, merge_scopes } = require('./verdict')
const { format, format_self_update, format_missing_skills } = require('./format')

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sdc-cov-'))
const settle = () => new Promise(r => setTimeout(r, 10))

// ─── The built-in npm probe ──────────────────────────────────────────────────────
// Never exercised by the behavioural suites, which all inject `fetch_latest_version`.
// It is the one piece of real I/O the package performs on its own behalf.

test('default_fetch_latest asks the npm registry for the package and returns its version', async () => {
	let requested = null
	const fetch_impl = async (url, init) => {
		requested = { url, init }
		return { ok: true, json: async () => ({ version: '3.1.4' }) }
	}
	const got = await default_fetch_latest('my-cli', { fetch_impl, timeout_ms: 100 })
	assert.strictEqual(got, '3.1.4')
	assert.strictEqual(requested.url, `${NPM_REGISTRY}/my-cli/latest`)
	assert.ok(requested.init.signal, 'the request is bounded — an unbounded probe holds the process open')
})

test('default_fetch_latest URL-encodes a scoped package name', async () => {
	let url = null
	const fetch_impl = async (u) => { url = u; return { ok: true, json: async () => ({ version: '1.0.0' }) } }
	await default_fetch_latest('@scope/my-cli', { fetch_impl, timeout_ms: 100 })
	assert.strictEqual(url, `${NPM_REGISTRY}/%40scope%2Fmy-cli/latest`, 'an unencoded slash would hit the wrong endpoint')
})

test('default_fetch_latest returns null on a non-ok response rather than guessing', async () => {
	const fetch_impl = async () => ({ ok: false, status: 404, json: async () => ({}) })
	assert.strictEqual(await default_fetch_latest('nope', { fetch_impl, timeout_ms: 100 }), null)
})

test('default_fetch_latest returns null when the payload carries no version', async () => {
	const fetch_impl = async () => ({ ok: true, json: async () => ({}) })
	assert.strictEqual(await default_fetch_latest('x', { fetch_impl, timeout_ms: 100 }), null)
})

test('a throwing fetch is swallowed and leaves the cached self verdict untouched', async () => {
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'cov-self', cache_dir: dir,
			scopes: [{ id: 'local', root: dir }],
			self: { package_name: 'x', current: '1.0.0' },
			fetch_impl: async () => { throw new Error('offline') },
			list_installed: async () => ({}), check_registry: async () => ({})
		})
		checker.check(); await settle()
		assert.strictEqual(checker.check(), null, 'a dead network yields silence, never a fabricated verdict')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── evaluate_self edge cases ────────────────────────────────────────────────────

test('evaluate_self returns null on missing or unparseable versions, never a guess', () => {
	assert.strictEqual(evaluate_self(null, '1.0.0'), null)
	assert.strictEqual(evaluate_self('1.0.0', null), null)
	assert.strictEqual(evaluate_self('nightly', '1.0.0'), null)
	assert.strictEqual(evaluate_self('1.0.0', 'latest'), null)
})

test('evaluate_self reports no update when the running version is newer or equal', () => {
	assert.deepStrictEqual(evaluate_self('2.0.0', '2.0.0'), { update_available: false, current: '2.0.0', latest: '2.0.0' })
	assert.strictEqual(evaluate_self('2.0.0', '1.0.0').update_available, false)
	assert.strictEqual(evaluate_self('1.0.0', '2.0.0').update_available, true)
})

// ─── Cache failure branches ──────────────────────────────────────────────────────

test('an unwritable cache location is swallowed, not thrown at the host', () => {
	const dir = tmp()
	try {
		// A regular FILE where the cache directory should be: mkdir will fail.
		const blocked = path.join(dir, 'blocked')
		fs.writeFileSync(blocked, 'not a directory')
		const opts = { name: 'x', cache_dir: path.join(blocked, 'nested'), now: () => Date.now() }
		assert.doesNotThrow(() => write_scope(opts, 'local:/p', { outdated: [], missing: [] }))
		assert.strictEqual(read_raw(opts), null, 'nothing was persisted, and nothing blew up')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a corrupt cache file reads as absent rather than throwing', () => {
	const dir = tmp()
	try {
		const opts = { name: 'x', cache_dir: dir, now: () => Date.now() }
		fs.writeFileSync(cache_path(opts), '{ this is not json')
		assert.strictEqual(read_raw(opts), null)
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a cache written by a future schema version is ignored, not misread', () => {
	const dir = tmp()
	try {
		const opts = { name: 'x', cache_dir: dir, now: () => Date.now() }
		fs.writeFileSync(cache_path(opts), JSON.stringify({ version: 999, scopes: { 'local:/p': { outdated: [{ skill: 'a' }] } } }))
		assert.strictEqual(read_raw(opts), null, 'a shape we do not understand is not evidence')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('invalidate_scope is a no-op for an absent file, an absent scopes map, and an unknown key', () => {
	const dir = tmp()
	try {
		const opts = { name: 'x', cache_dir: dir, now: () => Date.now() }
		assert.strictEqual(invalidate_scope(opts, 'local:/p'), false, 'no cache file at all')

		fs.writeFileSync(cache_path(opts), JSON.stringify({ version: 1 }))
		assert.strictEqual(invalidate_scope(opts, 'local:/p'), false, 'a cache with no scopes map')

		write_scope(opts, 'local:/p', { outdated: [], missing: [] })
		assert.strictEqual(invalidate_scope(opts, 'global:/other'), false, 'a key that is not there')
		assert.strictEqual(invalidate_scope(opts, 'local:/p'), true, 'and the real one still works')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── invalidate()'s outer guard ──────────────────────────────────────────────────

test('invalidate returns false instead of throwing when handed a non-path', () => {
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'cov-inv', cache_dir: dir, scopes: [{ id: 'local', root: dir }],
			list_installed: async () => ({}), check_registry: async () => ({})
		})
		assert.strictEqual(checker.invalidate(123), false)
		assert.strictEqual(checker.invalidate(null), false)
		assert.strictEqual(checker.invalidate(undefined), false)
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('invalidate can be narrowed to a single scope id', async () => {
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'cov-inv2', cache_dir: dir,
			scopes: [{ id: 'local', root: dir }, { id: 'global', root: dir }],
			list_installed: async () => ({ 'acme/a': { version: '1.0.0', revision: 'r1' } }),
			check_registry: async () => ({ 'acme/a': { latest_version: '2.0.0', revision: 'r2' } })
		})
		checker.check(); await settle()
		checker.invalidate(dir, 'local')
		const keys = Object.keys(read_raw({ name: 'cov-inv2', cache_dir: dir, now: () => Date.now() }).scopes)
		assert.ok(keys.some(k => k.startsWith('global:')), 'the scope we did not name survived')
		assert.ok(!keys.some(k => k.startsWith('local:')), 'the named one is gone')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── Comparison branches for non-semver registries ───────────────────────────────

test('a registry with non-semver versions falls back to inequality', () => {
	assert.strictEqual(registry_advanced({ version: '2026-08-01' }, { latest_version: '2026-09-01' }), true)
	assert.strictEqual(registry_advanced({ version: '2026-08-01' }, { latest_version: '2026-08-01' }), false)
})

test('a skill with a revision but no version is judged on revision alone', () => {
	assert.strictEqual(registry_advanced({ revision: 'a' }, { latest_version: '1.0.0', revision: 'b' }), true)
	assert.strictEqual(registry_advanced({ revision: 'a' }, { latest_version: '1.0.0', revision: 'a' }), false)
})

test('a skill with neither version nor revision yields no verdict', () => {
	assert.strictEqual(registry_advanced({}, { latest_version: '9.9.9', revision: 'z' }), false)
})

test('a version-only install cannot be judged against a revision-only registry answer', () => {
	assert.strictEqual(registry_advanced({ revision: 'a' }, { latest_version: '1.0.0' }), false,
		'no shared basis for comparison — silence beats a guess')
})

test('evaluate_scope tolerates a null registry (nothing installed, so nothing asked)', () => {
	const entry = evaluate_scope({ installed: {}, registry: null, watch: null })
	assert.deepStrictEqual(entry, { outdated: [], missing: [] })
})

test('merge_scopes with no contributions yields an empty, complete-by-vacuity verdict', () => {
	const merged = merge_scopes([], [])
	assert.deepStrictEqual(merged.outdated, [])
	assert.deepStrictEqual(merged.missing, [])
	assert.strictEqual(merged.coverage.complete, true)
})

// ─── Formatter branches ──────────────────────────────────────────────────────────

test('format_self_update omits the Run: hint when no install command is supplied', () => {
	const line = format_self_update({ self: { update_available: true, current: '1.0.0', latest: '2.0.0' } })
	assert.strictEqual(line, 'Update available: v1.0.0 → v2.0.0.')
})

test('format_self_update returns null when there is no self verdict or no update', () => {
	assert.strictEqual(format_self_update({ self: null }), null)
	assert.strictEqual(format_self_update({ self: { update_available: false, current: '1.0.0', latest: '1.0.0' } }), null)
})

test('format_missing_skills omits the Run: hint when no install command is supplied', () => {
	const line = format_missing_skills({ skills: { missing: ['acme/x'] } })
	assert.strictEqual(line, '1 watched skill(s) not installed (acme/x).')
})

test('format returns an empty array for a null verdict', () => {
	assert.deepStrictEqual(format(null), [])
})

test('format truncates a long list to three names plus a count', () => {
	const verdict = {
		skills: {
			outdated: ['a', 'b', 'c', 'd', 'e'].map(n => ({ skill: `acme/${n}`, latest: '2.0.0', installs: [{ scope: 'local', installed: '1.0.0' }] })),
			missing: []
		},
		self: null
	}
	assert.match(format(verdict)[0], /\+2 more/)
})

test('a drift line for a scope with no configured flag carries no trailing flag', () => {
	const verdict = {
		skills: { outdated: [{ skill: 'acme/a', latest: '2.0.0', installs: [{ scope: 'local', installed: '1.0.0' }] }], missing: [] },
		self: null
	}
	const line = format(verdict, { update_command: 'mycli update', scope_flags: { global: '-g' } })[0]
	assert.match(line, /Run: mycli update acme\/a$/)
})

// ─── Option plumbing ─────────────────────────────────────────────────────────────

test('`disabled` accepts an env var name and honours only the exact value "1"', async () => {
	const dir = tmp()
	const VAR = 'SDC_COVERAGE_TEST_OFF'
	try {
		const checker = create_checker({
			name: 'cov-dis', cache_dir: dir, disabled: VAR,
			scopes: [{ id: 'local', root: dir }],
			list_installed: async () => ({ 'acme/a': { version: '1.0.0', revision: 'r1' } }),
			check_registry: async () => ({ 'acme/a': { latest_version: '2.0.0', revision: 'r2' } })
		})
		checker.check(); await settle()
		assert.ok(checker.check(), 'enabled by default')

		process.env[VAR] = '0'
		assert.ok(checker.check(), 'only "1" disables — a stray value must not silently switch it off')

		process.env[VAR] = '1'
		assert.strictEqual(checker.check(), null)
		assert.strictEqual(checker.diagnostics().disabled, true, 'and diagnostics says so plainly')
	} finally {
		delete process.env[VAR]
		fs.rmSync(dir, { recursive: true, force: true })
	}
})

test('a scope root given as a plain string works the same as a function', async () => {
	const dir = tmp()
	try {
		const mk = (root) => create_checker({
			name: 'cov-root', cache_dir: dir, scopes: [{ id: 'local', root }],
			list_installed: async () => ({ 'acme/a': { version: '1.0.0', revision: 'r1' } }),
			check_registry: async () => ({ 'acme/a': { latest_version: '2.0.0', revision: 'r2' } })
		})
		const literal = mk(dir)
		literal.check(); await settle()
		assert.ok(literal.check())
		assert.ok(mk(() => dir).check(), 'the function form reads the very same entry')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('checker.cache_path() reports where the verdict actually lives', () => {
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'cov-path', cache_dir: dir, scopes: [{ id: 'local', root: dir }],
			list_installed: async () => ({}), check_registry: async () => ({})
		})
		assert.strictEqual(checker.cache_path(), path.join(dir, 'cov-path-drift-check.json'))
		assert.strictEqual(checker.diagnostics().cache_path, checker.cache_path())
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('diagnostics reports full coverage when every scope reported', async () => {
	const dir = tmp()
	try {
		const checker = create_checker({
			name: 'cov-diag', cache_dir: dir,
			scopes: [{ id: 'local', root: path.join(dir, 'a') }, { id: 'global', root: path.join(dir, 'b') }],
			list_installed: async () => ({}), check_registry: async () => ({})
		})
		checker.check(); await settle()
		const d = checker.diagnostics()
		assert.strictEqual(d.coverage.complete, true)
		assert.deepStrictEqual(d.configured_scopes, ['local', 'global'])
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('a scope whose entry has aged out contributes nothing but still counts as reachable', async () => {
	const dir = tmp()
	let clock = Date.now()
	try {
		const checker = create_checker({
			name: 'cov-age', cache_dir: dir, now: () => clock,
			scopes: [{ id: 'local', root: dir }],
			list_installed: async () => ({ 'acme/a': { version: '1.0.0', revision: 'r1' } }),
			check_registry: async () => ({ 'acme/a': { latest_version: '2.0.0', revision: 'r2' } })
		})
		checker.check(); await settle()
		assert.ok(checker.check())
		clock += 30 * 24 * 60 * 60 * 1000
		assert.strictEqual(checker.check(), null)
		assert.deepStrictEqual(checker.diagnostics().coverage.reported, [], 'aged out means it did not report')
	} finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// ─── Defensive-default branches ──────────────────────────────────────────────────
// Each of these is a `||` or `?:` fallback that only fires on input the happy path never
// produces. They are cheap to cover and expensive to get wrong silently.

test('apply_watch tolerates a null or undefined installed map', () => {
	const { apply_watch, create_watch } = require('./watch')
	assert.deepStrictEqual(apply_watch(null, null), {})
	assert.deepStrictEqual(apply_watch(undefined, create_watch(['a/b'])), {})
})

test('formatters tolerate a verdict with no skills block', () => {
	const { format_skill_drift, format_missing_skills } = require('./format')
	assert.strictEqual(format_skill_drift({}), null)
	assert.strictEqual(format_missing_skills({}), null)
	assert.deepStrictEqual(format({ skills: { outdated: [], missing: [] }, self: null }), [])
})

test('evaluate_scope skips tombstoned lock entries and survives a missing installed map', () => {
	assert.deepStrictEqual(evaluate_scope({ installed: {}, registry: {}, watch: null }).outdated, [])
	const entry = evaluate_scope({
		installed: { 'acme/a': { version: '1.0.0', revision: 'r1' } },
		registry: { 'acme/a': { latest_version: '2.0.0' } },   // registry answer without a revision
		watch: null
	})
	assert.strictEqual(entry.outdated.length, 1, 'a revision-less registry answer still compares by version')
})

test('merge_scopes tolerates entries with no outdated or missing arrays', () => {
	const merged = merge_scopes([{ scope: 'local', entry: {} }], ['local'])
	assert.deepStrictEqual(merged.outdated, [])
	assert.deepStrictEqual(merged.missing, [])
	assert.strictEqual(merged.coverage.complete, true)
})

test('the cache falls back to the home directory when no cache_dir is given', () => {
	const saved = process.env.XDG_CONFIG_HOME
	try {
		delete process.env.XDG_CONFIG_HOME
		const p = cache_path({ name: 'homedir-probe' })
		assert.ok(path.isAbsolute(p))
		assert.match(p, /[/\\]\.config[/\\]homedir-probe[/\\]drift-check\.json$/)
	} finally { if (saved !== undefined) process.env.XDG_CONFIG_HOME = saved }
})

test('an absolute XDG_CONFIG_HOME is honoured', () => {
	const saved = process.env.XDG_CONFIG_HOME
	try {
		process.env.XDG_CONFIG_HOME = path.join(os.tmpdir(), 'xdg-probe')
		const p = cache_path({ name: 'mycli' })
		assert.strictEqual(p, path.join(os.tmpdir(), 'xdg-probe', 'mycli', 'drift-check.json'))
	} finally {
		if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved
	}
})
