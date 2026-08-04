// ESLint flat config.
//
// WHY THIS EXISTS — this package is plain Node with NO build step, so a
// referenced-but-undefined identifier (a missing `require`, a renamed helper, a typo in
// a rarely-taken branch) is not caught until that exact branch executes. And it executes
// on somebody else's machine, inside somebody else's CLI, against a version already
// published to npm — which we cannot hot-fix. Lint is the cheapest possible net for the
// one class of bug that is fully deterministic.
//
// PHILOSOPHY — real fault patterns are ERRORS and block a release; hygiene findings are
// WARNINGS. Code style (tabs, no semicolons, snake_case) is deliberately NOT enforced
// here: style is a review conversation, not a build failure.

const js = require('@eslint/js')
const globals = require('globals')

module.exports = [
	{
		ignores: ['**/node_modules/**', '**/coverage/**'],
	},

	js.configs.recommended,

	{
		languageOptions: {
			ecmaVersion: 'latest',
			sourceType: 'commonjs',
			globals: {
				...globals.node,
				fetch: 'readonly',
				AbortController: 'readonly',
				AbortSignal: 'readonly',
				URL: 'readonly',
			},
		},
		rules: {
			// ── The gate: real-fault patterns are errors ──
			'no-undef': 'error',
			'no-unreachable': 'error',
			'no-unsafe-negation': 'error',
			'no-self-assign': 'error',
			'valid-typeof': 'error',
			'no-dupe-keys': 'error',
			'no-dupe-args': 'error',
			'no-duplicate-case': 'error',
			'require-atomic-updates': 'error',
			'no-constant-condition': ['error', { checkLoops: false }],

			// An empty catch is a deliberate, documented idiom in this package (a drift
			// probe must never break the host command), but it must be ANNOTATED so the
			// next reader can tell "intentionally swallowed" from "forgot to handle".
			'no-empty': ['error', { allowEmptyCatch: false }],

			// ── Hygiene: warnings, never block a release ──
			'no-unused-vars': ['warn', {
				argsIgnorePattern: '^_',
				varsIgnorePattern: '^_',
				caughtErrors: 'none',
			}],
			'no-console': ['warn'],
		},
	},

	{
		// Tests may log and may build deliberately malformed inputs.
		files: ['**/*.test.js'],
		rules: {
			'no-console': 'off',
		},
	},
]
