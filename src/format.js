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
//
// Every field the verdict can carry needs a renderer here. A verdict that reports news
// but formats to an empty array is worse than no verdict at all: the checker did its job
// and the user is told nothing.

const MAX_NAMED = 3

const summarise = (names) => {
	const shown = names.slice(0, MAX_NAMED).join(', ')
	const more = names.length > MAX_NAMED ? `, +${names.length - MAX_NAMED} more` : ''
	return `${shown}${more}`
}

// Names the outdated skills explicitly rather than suggesting a bulk "update all".
// A bulk command usually only reaches top-level installs, so it can silently fail to
// touch a skill that arrived as someone else's dependency — the exact skill most likely
// to have quietly fallen behind.
const format_skill_drift = (verdict, { update_command = 'update', scope_flags = null } = {}) => {
	const items = (verdict.skills && verdict.skills.outdated) || []
	if (!items.length) return null

	// Grouped by the scope each stale copy lives in, so a skill that is behind both
	// locally and globally produces BOTH commands. One update run writes one scope; a
	// single command would fix one copy and leave the nudge looking like it did nothing.
	const by_scope = new Map()
	for (const item of items)
		for (const install of item.installs || [{ scope: item.scope }]) {
			if (!by_scope.has(install.scope)) by_scope.set(install.scope, [])
			by_scope.get(install.scope).push(item.skill)
		}

	// One update run writes one scope, so the scopes are named separately and each gets
	// whatever flag the host uses to address it (e.g. `-g` for a machine-wide install).
	const cmds = [...by_scope.entries()].map(([scope, names]) => {
		const flag = scope_flags && scope_flags[scope]
		return `${update_command} ${names.join(' ')}${flag ? ' ' + flag : ''}`.trim()
	})

	return `${items.length} installed skill(s) behind the registry (${summarise(items.map(i => i.skill))}). Run: ${cmds.join('  &&  ')}`
}

// A watched skill that is installed nowhere. Deliberately worded as an install prompt
// and never as an update nudge — telling someone to "update" a skill they do not have
// sends them to a command that cannot help them.
const format_missing_skills = (verdict, { install_skill_command = null } = {}) => {
	const names = (verdict.skills && verdict.skills.missing) || []
	if (!names.length) return null
	const how = install_skill_command ? ` Run: ${install_skill_command} ${names.join(' ')}` : ''
	return `${names.length} watched skill(s) not installed (${summarise(names)}).${how}`
}

const format_self_update = (verdict, { install_command } = {}) => {
	if (!verdict.self || !verdict.self.update_available) return null
	const { current, latest } = verdict.self
	const how = install_command ? ` Run: ${install_command}` : ''
	return `Update available: v${current} → v${latest}.${how}`
}

// The whole verdict as lines a host can print. Empty array only when the verdict really
// has nothing in it.
const format = (verdict, opts = {}) => {
	if (!verdict) return []
	return [
		format_self_update(verdict, opts),
		format_skill_drift(verdict, opts),
		format_missing_skills(verdict, opts)
	].filter(Boolean)
}

module.exports = { format, format_skill_drift, format_missing_skills, format_self_update }
