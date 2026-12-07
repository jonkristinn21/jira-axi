import { encode } from '@toon-format/toon'
import { AxiError } from 'axi-sdk-js'
import { acliJson, assertBatchSuccess, unwrapValues } from '../acli.js'
import { jiraRest } from '../rest.js'
import { takeFlag, takeBoolFlag, getPositional } from '../args.js'
import type { JiraContext } from '../context.js'
import { stripProjectArgs } from '../context.js'
import { custom, renderList, renderHelp, renderOutput, adfToText, truncate, relativeFromIso } from '../toon.js'
import { getSuggestions } from '../suggestions.js'

export const ISSUE_HELP = `
usage: jira-axi issue <subcommand> [flags]
subcommands[6]:
  list, view <KEY>, create, comment <KEY>, transition <KEY>, edit <KEY>
flags{list}:
  --project/-p <KEY>, --jql <query>, --assignee <user>, --status <status>, --limit <n> (default 20), --mine
flags{view}:
  --full (show complete description)
flags{create}:
  --project/-p <KEY> (required), --summary/-s <text> (required), --type/-t <type> (default Story), --description/-d <text>, --assignee/-a <email>, --parent <KEY>
flags{comment}:
  --body/-b <text> (required)
flags{transition}:
  --status/-s <status> (required)
flags{edit}:
  --points <n|none>, --sprint <ID|none>, --field <name or ID>=<value> (repeatable; empty value clears)
  at least one; needs JIRA_API_TOKEN. Values: plain for text, numbers, dates and single options;
  comma-separated for multi-select and label fields; JSON for anything else
examples:
  jira-axi issue list --project TEAM --status "In Progress"
  jira-axi issue list --mine
  jira-axi issue view TEAM-123
  jira-axi issue create --project TEAM --summary "Fix login bug" --type Bug
  jira-axi issue create --project TEAM --summary "Nested work" --type Story --parent TEAM-456
  jira-axi issue comment TEAM-123 --body "Looking into this"
  jira-axi issue transition TEAM-123 --status "Done"
  jira-axi issue edit TEAM-123 --points 3 --sprint 42
  jira-axi issue edit TEAM-123 --field "Team=Platform" --field customfield_10050=2026-12-31
`.trim()

const listSchema = [
  custom('key', item => item.key),
  custom('title', item => item.fields?.summary ?? null),
  custom('type', item => item.fields?.issuetype?.name?.toLowerCase() ?? null),
  custom('status', item => item.fields?.status?.name?.toLowerCase() ?? null),
  custom('assignee', item => item.fields?.assignee?.displayName ?? 'unassigned'),
]


export async function issueCommand(args: string[], ctx: JiraContext | undefined): Promise<string> {
  const stripped = stripProjectArgs(args)
  const sub = stripped[0]
  const subArgs = stripped.slice(1)

  switch (sub) {
    case 'list': return issueList(subArgs, ctx)
    case 'view': return issueView(subArgs)
    case 'create': return issueCreate(subArgs, ctx)
    case 'comment': return issueComment(subArgs)
    case 'transition': return issueTransition(subArgs)
    case 'edit': return issueEdit(subArgs)
    default:
      return ISSUE_HELP
  }
}

async function issueList(args: string[], ctx: JiraContext | undefined): Promise<string> {
  const project = takeFlag(args, '--project') ?? takeFlag(args, '-p') ?? ctx?.project
  const rawJql = takeFlag(args, '--jql')
  const assignee = takeFlag(args, '--assignee')
  const status = takeFlag(args, '--status')
  const limit = takeFlag(args, '--limit') ?? '20'
  const mine = takeBoolFlag(args, '--mine')

  let jql = rawJql
  if (!jql) {
    const parts: string[] = []
    if (project) parts.push(`project = "${project}"`)
    if (mine) parts.push('assignee = currentUser()')
    if (assignee) parts.push(`assignee = "${assignee}"`)
    if (status) parts.push(`status = "${status}"`)
    parts.push('ORDER BY updated DESC')
    jql = parts.join(' AND ').replace(' AND ORDER', ' ORDER')
  }

  const result = await acliJson(['jira', 'workitem', 'search', '--jql', jql, '--json', '--limit', limit])
  const { items, total } = unwrapValues<any>(result)

  const blocks: string[] = []
  if (items.length) {
    blocks.push(renderList('issues', items, listSchema))
    if (total > items.length) blocks.push(`count: ${items.length} of ${total} total`)
    else blocks.push(`count: ${items.length}`)
  } else {
    blocks.push('issues: 0 found')
  }
  blocks.push(renderHelp(getSuggestions({ domain: 'issue', action: 'list', project, isEmpty: items.length === 0 })))
  return renderOutput(blocks)
}

async function issueView(args: string[]): Promise<string> {
  const key = getPositional(args, 0)
  if (!key) throw new AxiError('Missing issue key. Usage: jira-axi issue view <KEY>', 'VALIDATION_ERROR')
  const full = takeBoolFlag(args, '--full')

  const item = await acliJson(['jira', 'workitem', 'view', key, '--json', '--fields', 'key,issuetype,summary,status,assignee,description,updated,created,priority,labels,parent,reporter'])

  const f = item.fields ?? {}
  const rawDesc = adfToText(f.description)
  const desc = full ? rawDesc : truncate(rawDesc, 300)

  const detail: Record<string, any> = {
    key: item.key,
    title: f.summary,
    type: f.issuetype?.name?.toLowerCase(),
    status: f.status?.name?.toLowerCase(),
    priority: f.priority?.name?.toLowerCase(),
    assignee: f.assignee?.displayName ?? 'unassigned',
    reporter: f.reporter?.displayName ?? null,
    updated: relativeFromIso(f.updated),
    created: relativeFromIso(f.created),
  }
  if (desc) detail['description'] = desc

  const labels: string[] = Array.isArray(f.labels) ? f.labels : []
  if (labels.length) detail['labels'] = labels.join(',')

  const parent = f.parent?.key
  if (parent) detail['parent'] = parent

  const blocks = [
    encode({ issue: detail }),
    renderHelp(getSuggestions({ domain: 'issue', action: 'view', key })),
  ]
  return renderOutput(blocks)
}

async function issueCreate(args: string[], ctx: JiraContext | undefined): Promise<string> {
  const project = takeFlag(args, '--project') ?? takeFlag(args, '-p') ?? ctx?.project
  const summary = takeFlag(args, '--summary') ?? takeFlag(args, '-s')
  const type = takeFlag(args, '--type') ?? takeFlag(args, '-t') ?? 'Story'
  const description = takeFlag(args, '--description') ?? takeFlag(args, '-d')
  const assignee = takeFlag(args, '--assignee') ?? takeFlag(args, '-a')
  const parent = takeFlag(args, '--parent')

  if (!project) throw new AxiError('--project/-p is required', 'VALIDATION_ERROR', ['Set JIRA_AXI_PROJECT env var or pass --project KEY'])
  if (!summary) throw new AxiError('--summary/-s is required', 'VALIDATION_ERROR')

  const acliArgs = ['jira', 'workitem', 'create', '--project', project, '--summary', summary, '--type', type, '--json']
  if (description) acliArgs.push('--description', description)
  if (assignee) acliArgs.push('--assignee', assignee)
  if (parent) acliArgs.push('--parent', parent)

  const result = await acliJson(acliArgs)
  const key = result.key ?? result.id

  const blocks = [
    encode({ created: { key, project, type: type.toLowerCase(), title: summary } }),
    renderHelp(getSuggestions({ domain: 'issue', action: 'create', key })),
  ]
  return renderOutput(blocks)
}

async function issueComment(args: string[]): Promise<string> {
  const key = getPositional(args, 0)
  if (!key) throw new AxiError('Missing issue key. Usage: jira-axi issue comment <KEY> --body "..."', 'VALIDATION_ERROR')
  const body = takeFlag(args, '--body') ?? takeFlag(args, '-b')
  if (!body) throw new AxiError('--body/-b is required', 'VALIDATION_ERROR')

  const result = await acliJson(['jira', 'workitem', 'comment', 'create', '--key', key, '--body', body, '--json'])
  assertBatchSuccess(result, `comment on ${key}`)

  return renderOutput([
    encode({ commented: { key } }),
    renderHelp([`Run \`jira-axi issue view ${key}\` to see the updated issue`]),
  ])
}

async function issueTransition(args: string[]): Promise<string> {
  const key = getPositional(args, 0)
  if (!key) throw new AxiError('Missing issue key. Usage: jira-axi issue transition <KEY> --status "..."', 'VALIDATION_ERROR')
  const status = takeFlag(args, '--status') ?? takeFlag(args, '-s')
  if (!status) throw new AxiError('--status/-s is required', 'VALIDATION_ERROR')

  const result = await acliJson(['jira', 'workitem', 'transition', '--key', key, '--status', status, '--json', '--yes'])
  assertBatchSuccess(result, `move ${key} to "${status}"`)

  return renderOutput([
    encode({ transitioned: { key, status } }),
    renderHelp([`Run \`jira-axi issue view ${key}\` to confirm the new status`]),
  ])
}

interface JiraField { id: string; name: string; schema?: { type?: string; items?: string } }

async function issueEdit(args: string[]): Promise<string> {
  const key = getPositional(args, 0)
  if (!key) throw new AxiError('Missing issue key. Usage: jira-axi issue edit <KEY> --field <name>=<value>', 'VALIDATION_ERROR')
  const points = takeFlag(args, '--points')
  const sprint = takeFlag(args, '--sprint')
  const rawFields: string[] = []
  for (let f = takeFlag(args, '--field'); f !== undefined; f = takeFlag(args, '--field')) rawFields.push(f)
  if (points === undefined && sprint === undefined && !rawFields.length) {
    throw new AxiError('Pass --points, --sprint or --field', 'VALIDATION_ERROR', ['Run `jira-axi issue edit --help` for usage'])
  }

  const updates: Record<string, unknown> = {}
  const edited: JiraField[] = []
  if (points !== undefined || rawFields.length) {
    const fields: JiraField[] = await jiraRest('GET', '/rest/api/3/field')
    if (points !== undefined) {
      const field = storyPointsField(fields)
      updates[field.id] = fieldValue(field, points === 'none' ? '' : points)
      edited.push(field)
    }
    for (const raw of rawFields) {
      const eq = raw.indexOf('=')
      if (eq <= 0) throw new AxiError(`--field takes <name or ID>=<value>, got "${raw}"`, 'VALIDATION_ERROR')
      const field = findField(fields, raw.slice(0, eq).trim())
      updates[field.id] = fieldValue(field, raw.slice(eq + 1))
      edited.push(field)
    }
    await jiraRest('PUT', `/rest/api/3/issue/${encodeURIComponent(key)}`, { fields: updates })
  }

  if (sprint !== undefined) {
    if (sprint === 'none') {
      await jiraRest('POST', '/rest/agile/1.0/backlog/issue', { issues: [key] })
    } else {
      if (!/^\d+$/.test(sprint)) throw new AxiError(`--sprint takes a sprint ID or "none", got "${sprint}"`, 'VALIDATION_ERROR', ['Run `jira-axi sprint list --board <ID>` to find sprint IDs'])
      await jiraRest('POST', `/rest/agile/1.0/sprint/${sprint}/issue`, { issues: [key] })
    }
  }

  const readBack = ['sprint', ...edited.map(f => f.id)].join(',')
  const after = await jiraRest('GET', `/rest/agile/1.0/issue/${encodeURIComponent(key)}?fields=${readBack}`)
  const result: Record<string, any> = { key }
  for (const f of edited) result[f.name] = displayValue(after.fields?.[f.id])
  if (sprint !== undefined) result['sprint'] = after.fields?.sprint ? `${after.fields.sprint.name} (${after.fields.sprint.id})` : 'backlog'

  return renderOutput([
    encode({ edited: result }),
    renderHelp([`Run \`jira-axi issue view ${key}\` to see the issue`]),
  ])
}

/** The story points field by name; JIRA_AXI_POINTS_FIELD overrides it. */
function storyPointsField(fields: JiraField[]): JiraField {
  const override = process.env.JIRA_AXI_POINTS_FIELD
  if (override) return findField(fields, override)
  const match = fields.find(f => /^story points?$/i.test(f.name)) ?? fields.find(f => /story point/i.test(f.name))
  if (!match) throw new AxiError('This Jira site has no story points field', 'VALIDATION_ERROR', ['Set JIRA_AXI_POINTS_FIELD to the field ID, e.g. customfield_10016'])
  return match
}

function findField(fields: JiraField[], ref: string): JiraField {
  const byId = fields.find(f => f.id === ref)
  if (byId) return byId
  const byName = fields.filter(f => f.name.toLowerCase() === ref.toLowerCase())
  if (byName.length === 1) return byName[0]!
  if (byName.length > 1) {
    throw new AxiError(`Several fields are named "${ref}": ${byName.map(f => f.id).join(', ')}`, 'VALIDATION_ERROR', ['Pass the field ID instead'])
  }
  throw new AxiError(`No field named "${ref}"`, 'VALIDATION_ERROR', ['Pass the exact field name or its ID, e.g. customfield_10050'])
}

/** Converts a command-line value to what Jira expects for the field's type; JSON passes through. */
function fieldValue(field: JiraField, raw: string): unknown {
  if (raw === '') return null
  const trimmed = raw.trim()
  if (/^[[{]/.test(trimmed)) {
    try { return JSON.parse(trimmed) } catch { throw new AxiError(`Invalid JSON for ${field.name}: ${raw}`, 'VALIDATION_ERROR') }
  }
  const type = field.schema?.type
  const items = field.schema?.items
  const list = () => raw.split(',').map(s => s.trim()).filter(Boolean)
  switch (type) {
    case 'number': {
      const n = Number(raw)
      if (!Number.isFinite(n)) throw new AxiError(`${field.name} takes a number, got "${raw}"`, 'VALIDATION_ERROR')
      return n
    }
    case 'string': case 'date': case 'datetime': return raw
    case 'option': return { value: raw }
    case 'user': return { accountId: raw }
    case 'array':
      if (items === 'string') return list()
      if (items === 'option') return list().map(value => ({ value }))
      break
  }
  throw new AxiError(`${field.name} (${type ?? 'unknown type'}) needs a JSON value`, 'VALIDATION_ERROR', [`Example: --field "${field.name}={\"id\": \"10001\"}"`])
}

function displayValue(v: any): any {
  if (v === null || v === undefined) return 'none'
  if (Array.isArray(v)) return v.length ? v.map(displayValue).join(',') : 'none'
  if (typeof v === 'object') return v.value ?? v.name ?? v.displayName ?? v.key ?? JSON.stringify(v)
  return v
}
