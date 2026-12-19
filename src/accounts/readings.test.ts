import { describe, expect, it } from 'vitest'
import { createAccountsModule } from './index.js'
import { AccountReadings } from './readings.js'
import type { AccountReader, ExternalAccount } from './types.js'

const people = [{ id: 'p1', name: 'Ana Prado', preferredName: null, workEmail: 'ana@example.com' }]

const ana: ExternalAccount = {
  id: 'g1',
  emails: ['ana@example.com'],
  name: 'Ana Prado',
  login: null,
  active: true,
}
const shared: ExternalAccount = {
  id: 'g2',
  emails: ['contato@example.com'],
  name: 'Contato',
  login: null,
  active: true,
}

function reader(results: (ExternalAccount[] | Error)[]): AccountReader {
  return {
    systemId: 'google',
    read: async () => {
      const next = results.shift()
      if (!next || next instanceof Error) throw next ?? new Error('no answer')
      return next
    },
  }
}

describe('account readings', () => {
  it('shows every read system, off until its reader answers', async () => {
    const readings = new AccountReadings({
      readers: [reader([[ana, shared]])],
      now: () => new Date('2026-12-15T15:00:00.000Z'),
    })
    expect(readings.view(people).map((item) => [item.id, item.state])).toEqual([
      ['google', 'off'],
      ['github', 'off'],
      ['aws', 'off'],
      ['slack', 'off'],
      ['arvore', 'off'],
      ['metabase', 'off'],
      ['posthog', 'off'],
      ['sentry', 'off'],
      ['hubspot', 'off'],
      ['cloudflare', 'off'],
      ['crm', 'off'],
      ['polen', 'off'],
      ['propolis', 'off'],
      ['superautor', 'off'],
    ])
    await readings.refresh()
    const [google] = readings.view(people)
    expect(google).toMatchObject({
      name: 'Google Workspace',
      state: 'ok',
      readAt: '2026-12-15T15:00:00.000Z',
      accounts: 2,
      strays: [{ label: 'contato@example.com', name: 'Contato' }],
    })
    expect([...(google?.holders ?? [])]).toEqual(['p1'])
  })

  it('keeps the last good accounts and says the last reading failed', async () => {
    const logged: string[] = []
    const readings = new AccountReadings({
      readers: [reader([[ana], new Error('google users.list failed with status 403')])],
      log: (message) => logged.push(message),
    })
    await readings.refresh()
    await readings.refresh()
    const [google] = readings.view(people)
    expect(google?.state).toBe('failed')
    expect(google?.readAt).not.toBeNull()
    expect([...(google?.holders ?? [])]).toEqual(['p1'])
    expect(logged).toEqual(['account reading of google failed'])
  })

  it('keeps the photo of each active Google account by any of its e-mails', async () => {
    const withPhoto: ExternalAccount = {
      ...ana,
      emails: ['ana@example.com', 'ana.prado@example.com'],
      photoUrl: 'https://lh3.googleusercontent.com/a/ana',
    }
    const suspended: ExternalAccount = {
      ...shared,
      active: false,
      photoUrl: 'https://lh3.googleusercontent.com/a/contact',
    }
    const readings = new AccountReadings({ readers: [reader([[withPhoto, shared, suspended]])] })
    expect(readings.photoUrlOf('ana@example.com')).toBeNull()
    await readings.refresh()
    expect(readings.photoUrlOf('Ana@Example.com')).toBe('https://lh3.googleusercontent.com/a/ana')
    expect(readings.photoUrlOf('ana.prado@example.com')).toBe('https://lh3.googleusercontent.com/a/ana')
    expect(readings.photoUrlOf('contato@example.com')).toBeNull()
    expect(readings.photoUrlOf('nobody@example.com')).toBeNull()
  })

  it('keeps the photos of the last good reading when the next one fails', async () => {
    const withPhoto: ExternalAccount = { ...ana, photoUrl: 'https://lh3.googleusercontent.com/a/ana' }
    const readings = new AccountReadings({
      readers: [reader([[withPhoto], new Error('google users.list failed with status 500')])],
      log: () => undefined,
    })
    await readings.refresh()
    await readings.refresh()
    expect(readings.photoUrlOf('ana@example.com')).toBe('https://lh3.googleusercontent.com/a/ana')
  })

  it('does not start a loop without readers', () => {
    const module = createAccountsModule({
      config: {
        google: null,
        slack: null,
        github: null,
        aws: null,
        arvore: null,
        arvoreExecutor: null,
        metabase: null,
        posthog: null,
        sentry: null,
        hubspot: null,
        cloudflare: null,
        internal: {},
        revoke: { systems: [], awsDisableFunctionArn: null, cloudflareToken: null },
        intervalMs: 3_600_000,
      },
    })
    expect(module.start()).toBeUndefined()
  })
})
