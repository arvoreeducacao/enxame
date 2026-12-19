import { describe, expect, it } from 'vitest'
import {
  AUDIT_EVENT,
  createSlackTechBot,
  loadTechBotConfig,
  mergeTechBotResult,
  REVOCATION_EVENT,
} from './tech-bot.js'

const audit = (email: string, findings: { system: string; status: string }[]) => ({
  type: AUDIT_EVENT,
  payload: { email, github_login: '', findings, manual: ['Figma'] },
})

describe('tech bot result', () => {
  it('is not audited until the bot posts its audit for the same e-mail', () => {
    expect(mergeTechBotResult('ana@example.com', [])).toEqual({ audited: false, systems: [], manual: [] })
    expect(
      mergeTechBotResult('ana@example.com', [
        audit('bia@example.com', [{ system: 'GitHub', status: 'has_access' }]),
      ]).audited,
    ).toBe(false)
  })

  it('applies the revocation outcomes over the latest audit', () => {
    const result = mergeTechBotResult('Ana@Example.com', [
      audit('ana@example.com', [
        { system: 'GitHub', status: 'has_access' },
        { system: 'Metabase', status: 'likely' },
        { system: 'Pritunl', status: 'not_checked' },
        { system: 'Linear', status: 'no_access' },
      ]),
      {
        type: REVOCATION_EVENT,
        payload: {
          email: 'ana@example.com',
          results: [
            { system: 'GitHub', outcome: 'revoked' },
            { system: 'Metabase', outcome: 'failed' },
            { system: 'Linear', outcome: 'no_revoker' },
          ],
        },
      },
    ])
    expect(result).toEqual({
      audited: true,
      manual: ['Figma'],
      systems: [
        { system: 'GitHub', state: 'revoked' },
        { system: 'Metabase', state: 'failed' },
        { system: 'Pritunl', state: 'not_checked' },
        { system: 'Linear', state: 'clean' },
      ],
    })
  })

  it('starts over from a newer audit', () => {
    const result = mergeTechBotResult('ana@example.com', [
      audit('ana@example.com', [{ system: 'GitHub', status: 'has_access' }]),
      {
        type: REVOCATION_EVENT,
        payload: { email: 'ana@example.com', results: [{ system: 'GitHub', outcome: 'failed' }] },
      },
      audit('ana@example.com', [{ system: 'GitHub', status: 'no_access' }]),
    ])
    expect(result.systems).toEqual([{ system: 'GitHub', state: 'clean' }])
  })
})

describe('slack tech bot', () => {
  it('mentions the bot with the e-mail and a valid github login, and reads the thread metadata', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (url.endsWith('chat.postMessage')) return new Response(JSON.stringify({ ok: true, ts: '1.0' }))
      return new Response(
        JSON.stringify({
          ok: true,
          messages: [
            { ts: '1.0' },
            {
              ts: '1.1',
              metadata: { event_type: AUDIT_EVENT, event_payload: audit('ana@example.com', []).payload },
            },
          ],
        }),
      )
    }) as typeof fetch
    const bot = createSlackTechBot({ token: 'xoxb-1', channel: 'C1', botUserId: 'U9' }, fetcher)
    expect(await bot.ask({ email: 'ana@example.com', githubLogin: 'ana-dev' })).toBe('1.0')
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      channel: 'C1',
      text: '<@U9> ana@example.com github: ana-dev',
      unfurl_links: false,
    })
    await bot.ask({ email: 'ana@example.com', githubLogin: 'bad login <@U1>' })
    expect(JSON.parse(String(calls[1]?.init?.body)).text).toBe('<@U9> ana@example.com')
    await expect(bot.ask({ email: 'not <@U1> mail', githubLogin: null })).rejects.toThrow('e-mail')
    expect((await bot.result('1.0', 'ana@example.com')).audited).toBe(true)
    expect(calls[2]?.url).toContain('conversations.replies?channel=C1&ts=1.0&include_all_metadata=true')
  })

  it('stays off without channel and bot user, and refuses malformed ids', () => {
    expect(loadTechBotConfig({ SLACK_BOT_TOKEN: 'xoxb-1' })).toBeUndefined()
    expect(
      loadTechBotConfig({
        SLACK_BOT_TOKEN: 'xoxb-1',
        OFFBOARDING_TECH_BOT_CHANNEL: 'C1',
        OFFBOARDING_TECH_BOT_USER: 'U9',
      }),
    ).toEqual({ token: 'xoxb-1', channel: 'C1', botUserId: 'U9' })
    expect(() =>
      loadTechBotConfig({
        SLACK_BOT_TOKEN: 'xoxb-1',
        OFFBOARDING_TECH_BOT_CHANNEL: '#x',
        OFFBOARDING_TECH_BOT_USER: 'U9',
      }),
    ).toThrow('channel')
  })
})
