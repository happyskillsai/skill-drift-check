const { test } = require('node:test')
const assert = require('node:assert')
const { create_watch, apply_watch } = require('./watch')

test('omitting watch means watch everything', () => {
	assert.strictEqual(create_watch(undefined), null)
	assert.strictEqual(create_watch(null), null)
})

// The distinction this package refuses to conflate: a config that failed to load
// produces [], and honouring it would be permanent confident silence.
test('an EMPTY watch array throws rather than silently disabling every check', () => {
	assert.throws(() => create_watch([]), /empty array/i)
})

test('a non-array watch throws', () => {
	assert.throws(() => create_watch('acme/x'), /must be an array/i)
	assert.throws(() => create_watch({ 'acme/x': true }), /must be an array/i)
})

test('watch entries must be non-empty strings', () => {
	assert.throws(() => create_watch(['acme/x', '']), /not non-empty strings/i)
	assert.throws(() => create_watch(['acme/x', null]), /not non-empty strings/i)
})

test('matching is case-insensitive on the owner/name coordinate', () => {
	const w = create_watch(['CloudlessLabs/Instant-Canvas'])
	assert.ok(w.has('cloudlesslabs/instant-canvas'))
	assert.ok(w.has('CLOUDLESSLABS/INSTANT-CANVAS'))
	assert.ok(!w.has('cloudlesslabs/something-else'))
})

test('watch preserves the caller\'s original spelling for reporting', () => {
	const w = create_watch(['  CloudlessLabs/Instant-Canvas  '])
	assert.deepStrictEqual(w.names, ['CloudlessLabs/Instant-Canvas'])
})

test('apply_watch narrows an installed map to the allowlist', () => {
	const installed = {
		'cloudlesslabs/instant-canvas': { version: '1.0.0' },
		'acme/unrelated': { version: '2.0.0' },
		'other/thing': { version: '3.0.0' }
	}
	const got = apply_watch(installed, create_watch(['cloudlesslabs/instant-canvas']))
	assert.deepStrictEqual(Object.keys(got), ['cloudlesslabs/instant-canvas'])
})

test('apply_watch with no allowlist keeps everything but drops tombstones', () => {
	const installed = { 'acme/a': { version: '1.0.0' }, 'acme/removed': null }
	const got = apply_watch(installed, null)
	assert.deepStrictEqual(Object.keys(got), ['acme/a'])
})
