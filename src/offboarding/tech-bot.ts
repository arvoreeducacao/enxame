import { z } from 'zod'

export const AUDIT_EVENT = 'offboarding_audit'
export const REVOCATION_EVENT = 'offboarding_revocation'

export type TechBotState = 'has_access' | 'likely' | 'not_checked' | 'clean' | 'revoked' | 'failed'

export type TechBotSystem = { system: string; state: TechBotState }

export type TechBotResult = { audited: boolean; systems: TechBotSystem[]; manual: string[] }

export type TechBotTarget = { email: string; githubLogin: string | null }

export type TechBot = {
  ask(target: TechBotTarget): Promise<string>
  result(thread: string, email: string): Promise<TechBotResult>
}

export type TechBotConfig = { token: string; channel: string; botUserId: string }

const auditSchema = z.object({
  email: z.string(),
  findings: z.array(
    z.object({ system: z.string(), status: z.enum(['has_access', 'likely', 'no_access', 'not_checked']) }),
  ),
  manual: z.array(z.string()).default([]),
})

const revocationSchema = z.object({
  email: z.string(),
  results: z.array(z.object({ system: z.string(), outcome: z.enum(['revoked', 'failed', 'no_revoker']) })),
})

const replySchema = z.object({
  ts: z.string(),
  metadata: z.object({ event_type: z.string(), event_payload: z.unknown() }).optional(),
})

const repliesSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  messages: z.array(replySchema).default([]),
  has_more: z.boolean().optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
})

const postSchema = z.object({ ok: z.boolean(), error: z.string().optional(), ts: z.string().optional() })

const LOGIN = /^[A-Za-z0-9-]{1,39}$/
const EMAIL = /^[^\s<>@|]+@[^\s<>@|]+$/

const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

export function mergeTechBotResult(
  email: string,
  events: readonly { type: string; payload: unknown }[],
): TechBotResult {
  let audit: z.infer<typeof auditSchema> | undefined
  const outcomes = new Map<string, 'revoked' | 'failed'>()
  for (const event of events) {
    if (event.type === AUDIT_EVENT) {
      const parsed = auditSchema.safeParse(event.payload)
      if (parsed.success && sameEmail(parsed.data.email, email)) {
        audit = parsed.data
        outcomes.clear()
      }
    }
    if (event.type === REVOCATION_EVENT) {
      const parsed = revocationSchema.safeParse(event.payload)
      if (!parsed.success || !sameEmail(parsed.data.email, email)) continue
      for (const result of parsed.data.results) {
        if (result.outcome === 'revoked') outcomes.set(result.system, 'revoked')
        if (result.outcome === 'failed') outcomes.set(result.system, 'failed')
      }
    }
  }
  if (!audit) return { audited: false, systems: [], manual: [] }
  const systems = audit.findings.map((finding): TechBotSystem => {
    const outcome = outcomes.get(finding.system)
    if (outcome) return { system: finding.system, state: outcome }
    if (finding.status === 'no_access') return { system: finding.system, state: 'clean' }
    return { system: finding.system, state: finding.status }
  })
  return { audited: true, systems, manual: audit.manual }
}

export function createSlackTechBot(config: TechBotConfig, fetcher: typeof fetch = fetch): TechBot {
  const headers = { authorization: `Bearer ${config.token}` }
  return {
    async ask(target) {
      if (!EMAIL.test(target.email)) throw new Error('the person has no valid work e-mail')
      const github =
        target.githubLogin && LOGIN.test(target.githubLogin) ? ` github: ${target.githubLogin}` : ''
      const response = await fetcher('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          channel: config.channel,
          text: `<@${config.botUserId}> ${target.email}${github}`,
          unfurl_links: false,
        }),
        signal: AbortSignal.timeout(20_000),
      })
      const body = postSchema.parse(await response.json())
      if (!body.ok || !body.ts) throw new Error(`Slack chat.postMessage failed: ${body.error ?? 'no ts'}`)
      return body.ts
    },
    async result(thread, email) {
      const events: { type: string; payload: unknown }[] = []
      let cursor = ''
      for (let page = 0; page < 5; page += 1) {
        const query = new URLSearchParams({
          channel: config.channel,
          ts: thread,
          include_all_metadata: 'true',
          limit: '200',
          ...(cursor ? { cursor } : {}),
        })
        const response = await fetcher(`https://slack.com/api/conversations.replies?${query}`, {
          headers,
          signal: AbortSignal.timeout(20_000),
        })
        const body = repliesSchema.parse(await response.json())
        if (!body.ok) throw new Error(`Slack conversations.replies failed: ${body.error ?? 'unknown'}`)
        for (const message of body.messages) {
          if (message.metadata)
            events.push({ type: message.metadata.event_type, payload: message.metadata.event_payload })
        }
        cursor = body.response_metadata?.next_cursor ?? ''
        if (!body.has_more || !cursor) break
      }
      return mergeTechBotResult(email, events)
    },
  }
}

export function loadTechBotConfig(env: NodeJS.ProcessEnv = process.env): TechBotConfig | undefined {
  const channel = env.OFFBOARDING_TECH_BOT_CHANNEL?.trim()
  const botUserId = env.OFFBOARDING_TECH_BOT_USER?.trim()
  const token = env.SLACK_BOT_TOKEN?.trim()
  if (!channel || !botUserId || !token) return undefined
  if (!/^C[A-Z0-9]+$/.test(channel))
    throw new Error('OFFBOARDING_TECH_BOT_CHANNEL must be a Slack channel id')
  if (!/^[UW][A-Z0-9]+$/.test(botUserId)) throw new Error('OFFBOARDING_TECH_BOT_USER must be a Slack user id')
  return { token, channel, botUserId }
}
