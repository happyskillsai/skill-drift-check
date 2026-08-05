const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { create_stamper } = require('./stamp')

const tmp_root = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sdc-stamp-'))
const write = (root, rel, body) => {
	const file = path.join(root, rel)
	fs.mkdirSync(path.dirname(file), { recursive: true })
	fs.writeFileSync(file, body)
	return file
}

test('omitting invalidate_on means no passive invalidation', () => {
	assert.strictEqual(create_stamper(undefined), null)
	assert.strictEqual(create_stamper(null), null)
})

// Same refusal as `watch: []`. An empty list is almost always a config that failed to
// load, and honouring it would silently disable the very feature the caller switched on.
test('an EMPTY invalidate_on array throws rather than silently doing nothing', () => {
	assert.throws(() => create_stamper([]), /empty array/i)
})

test('a non-array invalidate_on throws', () => {
	assert.throws(() => create_stamper('lock.json'), /must be an array/i)
	assert.throws(() => create_stamper({ lock: true }), /must be an array/i)
})

test('invalidate_on entries must be non-empty strings', () => {
	assert.throws(() => create_stamper(['lock.json', '']), /not non-empty strings/i)
	assert.throws(() => create_stamper(['lock.json', null]), /not non-empty strings/i)
})

test('a file that does not exist stamps as absent rather than throwing', () => {
	const root = tmp_root()
	try {
		const s = create_stamper(['.agents/skills-lock.json'])
		assert.match(s.of(root), /absent/)
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a root that does not exist at all stamps without throwing', () => {
	const s = create_stamper(['.agents/skills-lock.json'])
	assert.doesNotThrow(() => s.of(path.join(os.tmpdir(), 'sdc-nope-' + process.pid)))
})

// The negative control for every "it changed" assertion below: a stamper that returned a
// fresh value every call would pass all of them and invalidate the cache on every run.
test('an untouched file stamps identically across calls', () => {
	const root = tmp_root()
	try {
		write(root, '.agents/skills-lock.json', '{"skills":{}}')
		const s = create_stamper(['.agents/skills-lock.json'])
		assert.strictEqual(s.of(root), s.of(root))
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a changed file stamps differently', () => {
	const root = tmp_root()
	try {
		const s = create_stamper(['.agents/skills-lock.json'])
		write(root, '.agents/skills-lock.json', '{"skills":{}}')
		const before = s.of(root)
		write(root, '.agents/skills-lock.json', '{"skills":{"acme/a":{"version":"1.0.0"}}}')
		assert.notStrictEqual(s.of(root), before)
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// Size alone would miss this: a lock rewritten to the same length is a real update.
test('a same-size rewrite is caught by mtime', () => {
	const root = tmp_root()
	try {
		const s = create_stamper(['.agents/skills-lock.json'])
		const file = write(root, '.agents/skills-lock.json', '{"v":"1.0.0"}')
		const before = s.of(root)
		fs.writeFileSync(file, '{"v":"2.0.0"}')          // identical byte length
		const then = new Date(Date.now() + 5000)
		fs.utimesSync(file, then, then)
		assert.notStrictEqual(s.of(root), before)
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('deleting the file changes the stamp', () => {
	const root = tmp_root()
	try {
		const s = create_stamper(['.agents/skills-lock.json'])
		const file = write(root, '.agents/skills-lock.json', '{"skills":{}}')
		const before = s.of(root)
		fs.rmSync(file)
		assert.notStrictEqual(s.of(root), before)
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('every listed path contributes — a change in the second is still a change', () => {
	const root = tmp_root()
	try {
		const s = create_stamper(['a.json', 'b.json'])
		write(root, 'a.json', '{}')
		write(root, 'b.json', '{}')
		const before = s.of(root)
		write(root, 'b.json', '{"x":1}')
		assert.notStrictEqual(s.of(root), before)
	} finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('paths are resolved against the scope root, so two roots stamp independently', () => {
	const a = tmp_root(), b = tmp_root()
	try {
		const s = create_stamper(['lock.json'])
		write(a, 'lock.json', '{"one":1}')
		write(b, 'lock.json', '{"two":2,"padding":"xx"}')
		assert.notStrictEqual(s.of(a), s.of(b))
	} finally {
		fs.rmSync(a, { recursive: true, force: true })
		fs.rmSync(b, { recursive: true, force: true })
	}
})

test('an absolute path is honoured as-is rather than joined onto the root', () => {
	const root = tmp_root(), other = tmp_root()
	try {
		const abs = write(other, 'lock.json', '{"skills":{}}')
		const s = create_stamper([abs])
		const before = s.of(root)
		fs.writeFileSync(abs, '{"skills":{"acme/a":{}}}')
		assert.notStrictEqual(s.of(root), before)
	} finally {
		fs.rmSync(root, { recursive: true, force: true })
		fs.rmSync(other, { recursive: true, force: true })
	}
})
