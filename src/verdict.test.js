const { test } = require('node:test')
const assert = require('node:assert')
const { registry_advanced, evaluate_scope, merge_scopes } = require('./verdict')
const { create_watch } = require('./watch')

test('revision comparison wins when both sides have one', () => {
	assert.strictEqual(registry_advanced({ version: '1.0.0', revision: 'aaa' }, { latest_version: '1.0.0', revision: 'bbb' }), true,
		'a republish that reused the version string is still an advance')
	assert.strictEqual(registry_advanced({ version: '1.0.0', revision: 'aaa' }, { latest_version: '2.0.0', revision: 'aaa' }), false,
		'same revision is the same content, whatever the version string claims')
})

test('falls back to version comparison when a revision is missing', () => {
	assert.strictEqual(registry_advanced({ version: '1.0.0' }, { latest_version: '2.0.0' }), true)
	assert.strictEqual(registry_advanced({ version: '1.0.0' }, { latest_version: '1.0.0' }), false)
})

// The property that protects an author's unpublished work.
test('a locally bumped (ahead) skill is NOT reported as behind', () => {
	// The author bumped skill.json to 2.0.0 on disk; the lock still records what was
	// installed. We compare against the lock, never the working tree, so the registry
	// still matching the lock means no advance.
	const installed = { version: '1.0.0', revision: 'aaa' }
	assert.strictEqual(registry_advanced(installed, { latest_version: '1.0.0', revision: 'aaa' }), false)
})

test('an unavailable registry answer is never a verdict', () => {
	assert.strictEqual(registry_advanced({ version: '1.0.0', revision: 'a' }, { unavailable: true, latest_version: '9.9.9', revision: 'z' }), false)
	assert.strictEqual(registry_advanced({ version: '1.0.0' }, null), false)
	assert.strictEqual(registry_advanced({ version: '1.0.0' }, {}), false)
})

test('evaluate_scope reports only genuinely advanced skills', () => {
	const entry = evaluate_scope({
		installed: { 'acme/a': { version: '1.0.0', revision: 'a1' }, 'acme/b': { version: '2.0.0', revision: 'b1' } },
		registry: { 'acme/a': { latest_version: '1.1.0', revision: 'a2' }, 'acme/b': { latest_version: '2.0.0', revision: 'b1' } },
		watch: null
	})
	assert.deepStrictEqual(entry.outdated.map(o => o.skill), ['acme/a'])
	assert.deepStrictEqual(entry.missing, [])
})

test('a watched skill absent from the lock is `missing`, never `outdated`', () => {
	const entry = evaluate_scope({
		installed: {},
		registry: {},
		watch: create_watch(['cloudlesslabs/instant-canvas'])
	})
	assert.deepStrictEqual(entry.outdated, [])
	assert.deepStrictEqual(entry.missing, ['cloudlesslabs/instant-canvas'])
})

test('a watched skill present under different casing is NOT missing', () => {
	const entry = evaluate_scope({
		installed: { 'CloudlessLabs/Instant-Canvas': { version: '1.0.0', revision: 'x' } },
		registry: {},
		watch: create_watch(['cloudlesslabs/instant-canvas'])
	})
	assert.deepStrictEqual(entry.missing, [])
})

test('merge dedupes a skill outdated in both scopes but records both scopes', () => {
	const merged = merge_scopes([
		{ scope: 'local', entry: { outdated: [{ skill: 'acme/a', installed: '1.0.0', latest: '2.0.0' }], missing: [] } },
		{ scope: 'global', entry: { outdated: [{ skill: 'acme/a', installed: '1.0.0', latest: '2.0.0' }], missing: [] } }
	])
	assert.strictEqual(merged.outdated.length, 1, 'one concern, not two')
	assert.deepStrictEqual(merged.scopes.sort(), ['global', 'local'])
})

test('a watched skill installed in EITHER scope is not missing', () => {
	const merged = merge_scopes([
		{ scope: 'local', entry: { outdated: [], missing: ['cloudlesslabs/instant-canvas'] } },
		{ scope: 'global', entry: { outdated: [], missing: [] } }
	])
	assert.deepStrictEqual(merged.missing, [], 'installed globally is installed')
})

test('a watched skill missing from every scope is reported missing', () => {
	const merged = merge_scopes([
		{ scope: 'local', entry: { outdated: [], missing: ['cloudlesslabs/instant-canvas'] } },
		{ scope: 'global', entry: { outdated: [], missing: ['cloudlesslabs/instant-canvas'] } }
	])
	assert.deepStrictEqual(merged.missing, ['cloudlesslabs/instant-canvas'])
})
