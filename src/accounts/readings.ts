import { type MatchedPerson, matchAccounts } from './match.js'
import {
  type AccountReader,
  type ExternalAccount,
  type ReadState,
  type ReadSystemId,
  readSystemIds,
  type SystemReading,
} from './types.js'

export const readSystemLabels: Record<ReadSystemId, { name: string; icon: string }> = {
  google: { name: 'Google Workspace', icon: 'google-logo' },
  github: { name: 'GitHub', icon: 'github-logo' },
  aws: { name: 'AWS', icon: 'cloud' },
  slack: { name: 'Slack', icon: 'slack-logo' },
  arvore: { name: 'Plataforma Árvore', icon: 'tree' },
  metabase: { name: 'Metabase', icon: 'chart-bar' },
  posthog: { name: 'PostHog', icon: 'chart-line-up' },
  sentry: { name: 'Sentry', icon: 'bug' },
  hubspot: { name: 'HubSpot', icon: 'handshake' },
  cloudflare: { name: 'Cloudflare', icon: 'shield-check' },
  crm: { name: 'CRM', icon: 'handshake' },
  polen: { name: 'Pólen', icon: 'flower' },
  propolis: { name: 'Própolis', icon: 'kanban' },
  superautor: { name: 'SuperAutor', icon: 'pencil' },
}

export type Stray = { label: string; name: string | null }

export type ReadSystemView = {
  id: ReadSystemId
  name: string
  icon: string
  state: ReadState
  readAt: string | null
  accounts: number
  holders: ReadonlySet<string>
  strays: Stray[]
}

const strayOf = (account: ExternalAccount): Stray => ({
  label: account.emails[0] ?? account.login ?? account.name ?? account.id,
  name: account.name,
})

export class AccountReadings {
  private readonly readings = new Map<ReadSystemId, SystemReading>()
  private photoIndex: { source: ExternalAccount[]; byEmail: Map<string, string> } | undefined

  constructor(
    private readonly deps: {
      readers: readonly AccountReader[]
      now?: () => Date
      log?: (message: string, error?: unknown) => void
    },
  ) {}

  private now() {
    return (this.deps.now ?? (() => new Date()))()
  }

  get configured(): ReadSystemId[] {
    return this.deps.readers.map((reader) => reader.systemId)
  }

  async refresh(): Promise<void> {
    await Promise.all(
      this.deps.readers.map(async (reader) => {
        const previous = this.readings.get(reader.systemId)
        try {
          const accounts = await reader.read()
          this.readings.set(reader.systemId, {
            systemId: reader.systemId,
            state: 'ok',
            readAt: this.now().toISOString(),
            failedAt: null,
            accounts,
          })
        } catch (error) {
          this.deps.log?.(`account reading of ${reader.systemId} failed`, error)
          this.readings.set(reader.systemId, {
            systemId: reader.systemId,
            state: 'failed',
            readAt: previous?.readAt ?? null,
            failedAt: this.now().toISOString(),
            accounts: previous?.accounts ?? null,
          })
        }
      }),
    )
  }

  photoUrlOf(email: string): string | null {
    const accounts = this.readings.get('google')?.accounts
    if (!accounts) return null
    if (this.photoIndex?.source !== accounts) {
      const byEmail = new Map<string, string>()
      for (const account of accounts) {
        if (!account.active || !account.photoUrl) continue
        for (const address of account.emails) byEmail.set(address.toLowerCase(), account.photoUrl)
      }
      this.photoIndex = { source: accounts, byEmail }
    }
    return this.photoIndex.byEmail.get(email.trim().toLowerCase()) ?? null
  }

  accountsOf(systemId: ReadSystemId, people: readonly MatchedPerson[], personId: string): ExternalAccount[] {
    const accounts = this.readings.get(systemId)?.accounts
    if (!accounts) return []
    return matchAccounts(people, accounts).holders.get(personId) ?? []
  }

  current(): SystemReading[] {
    return readSystemIds.map(
      (systemId) =>
        this.readings.get(systemId) ?? {
          systemId,
          state: 'off',
          readAt: null,
          failedAt: null,
          accounts: null,
        },
    )
  }

  view(people: readonly MatchedPerson[]): ReadSystemView[] {
    return this.current().map((reading) => {
      const labels = readSystemLabels[reading.systemId]
      const base = { id: reading.systemId, ...labels, state: reading.state, readAt: reading.readAt }
      if (!reading.accounts) return { ...base, accounts: 0, holders: new Set<string>(), strays: [] }
      const { holders, strays } = matchAccounts(people, reading.accounts)
      return {
        ...base,
        accounts: reading.accounts.filter((account) => account.active).length,
        holders: new Set(holders.keys()),
        strays: strays.map(strayOf).sort((a, b) => a.label.localeCompare(b.label, 'pt-BR')),
      }
    })
  }
}
