// Human-readable rendering.
//
// Kept deliberately separate from the verdict so a host can ignore it entirely. A CLI
// with a structured output contract (a JSON envelope, a machine-readable warnings list)
// should emit the verdict object and format it its own way; these helpers exist so the
// common case — one line on stderr — does not have to be rewritten by every adopter.
//
// Both faces must come from ONE verdict. A tool that computes its human banner and its
// machine warning separately will eventually tell a user and an agent two different
// things about the same install.

const MAX_NAMED = 3

const list_skills = (items) => {
	const names = items.slice(0, MAX_NAMED).map(i => i.skill).join(', ')
	const more = items.length > MAX_NAMED ? `, +${items.length - MAX_NAMED} more` : ''
	return `${names}${more}`
}

// Names the outdated skills explicitly rather than suggesting a bulk "update all".
// A bulk command usually only reaches top-level installs, so it can silently fail to
// touch a skill that arrived as someone else's dependency — the exact skill most likely
// to have quietly fallen behind.
const format_skill_drift = (verdict, { update_command = 'update' } = {}) => {
	const items = verdict.skills.outdated
	if (!items.length) return null

	const by_scope = new Map()
	for (const item of items) {
		if (!by_scope.has(item.scope)) by_scope.set(item.scope, [])
		by_scope.get(item.scope).push(item.skill)
	}

	const cmds = [...by_scope.entries()].map(([scope, names]) => {
		const flags = verdict.scope_flags && verdict.scope_flags[scope]
		return `${update_command} ${names.join(' ')}${flags ? ' ' + flags : ''}`.trim()
	})

	return `${items.length} installed skill(s) behind the registry (${list_skills(items)}). Run: ${cmds.join('  &&  ')}`
}

const format_self_update = (verdict, { install_command } = {}) => {
	if (!verdict.self || !verdict.self.update_available) return null
	const { current, latest } = verdict.self
	const how = install_command ? ` Run: ${install_command}` : ''
	return `Update available: v${current} → v${latest}.${how}`
}

// The whole verdict as lines a host can print. Empty array when there is nothing to say.
const format = (verdict, opts = {}) => {
	if (!verdict) return []
	return [format_self_update(verdict, opts), format_skill_drift(verdict, opts)].filter(Boolean)
}

module.exports = { format, format_skill_drift, format_self_update }
