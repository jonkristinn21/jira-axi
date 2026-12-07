import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { AxiError } from 'axi-sdk-js'

const exec = promisify(execFile)

interface Credentials { site: string; email: string; token: string }

let cached: Credentials | undefined

/**
 * Jira REST credentials, for the few writes acli can't make (custom fields, sprints).
 * JIRA_API_TOKEN may hold the token or a 1Password `op://` reference; the site and
 * email default to the account acli is signed in with.
 */
async function credentials(): Promise<Credentials> {
  if (cached) return cached
  let token = process.env.JIRA_API_TOKEN
  if (!token) {
    throw new AxiError('JIRA_API_TOKEN is not set', 'AUTH_ERROR', [
      'Create a token at https://id.atlassian.com/manage-profile/security/api-tokens',
      'Export JIRA_API_TOKEN as the token or as a 1Password reference (op://vault/item/field)',
    ])
  }
  if (token.startsWith('op://')) token = (await run('op', ['read', token])).trim()

  let site = process.env.JIRA_AXI_SITE
  let email = process.env.JIRA_AXI_EMAIL
  if (!site || !email) {
    const status = await run('acli', ['jira', 'auth', 'status'])
    site ??= status.match(/Site:\s*(\S+)/)?.[1]
    email ??= status.match(/Email:\s*(\S+)/)?.[1]
  }
  if (!site || !email) {
    throw new AxiError('Could not tell which Jira site and account to use', 'AUTH_ERROR', [
      'Run `acli auth login`, or set JIRA_AXI_SITE and JIRA_AXI_EMAIL',
    ])
  }
  cached = { site: site.replace(/^https?:\/\//, '').replace(/\/$/, ''), email, token }
  return cached
}

async function run(cmd: string, args: string[]): Promise<string> {
  try {
    return (await exec(cmd, args)).stdout
  } catch (err: any) {
    throw new AxiError(`${cmd} failed: ${(err.stderr ?? String(err)).trim()}`, 'AUTH_ERROR')
  }
}

export async function jiraRest(method: string, path: string, body?: unknown): Promise<any> {
  const { site, email, token } = await credentials()
  const res = await fetch(`https://${site}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  if (!res.ok) throw restError(res.status, text)
  return text ? JSON.parse(text) : null
}

function restError(status: number, text: string): AxiError {
  let detail = text.slice(0, 300)
  try {
    const parsed = JSON.parse(text)
    const messages = [...(parsed.errorMessages ?? []), ...Object.values(parsed.errors ?? {})]
    if (messages.length) detail = messages.join('; ')
  } catch { /* keep the raw text */ }
  if (status === 401) return new AxiError('Jira rejected the API token', 'AUTH_ERROR', ['Check JIRA_API_TOKEN and JIRA_AXI_EMAIL'])
  if (status === 403) return new AxiError(`Permission denied: ${detail}`, 'PERMISSION_ERROR')
  if (status === 404) return new AxiError(`Not found: ${detail}`, 'NOT_FOUND')
  return new AxiError(`Jira returned ${status}: ${detail}`, 'REST_ERROR')
}
