import type { ServiceAccountKey } from '../recruiting/channels/google.js'
import { type ArvoreReaderConfig, arvoreConfigOf } from './arvore.js'
import { type ArvoreExecutorConfig, arvoreExecutorConfigOf } from './arvore-executor.js'
import type { AwsIdentityConfig } from './aws.js'
import { type CloudflareReaderConfig, cloudflareConfigOf } from './cloudflare.js'
import type { GitHubReaderConfig } from './github.js'
import type { GoogleDirectoryConfig } from './google.js'
import { type HubSpotReaderConfig, hubspotConfigOf } from './hubspot.js'
import {
  type InternalUserSystem,
  type InternalUsersConfig,
  internalUserSystems,
  internalUsersConfigOf,
} from './internal-users.js'
import { type MetabaseReaderConfig, metabaseConfigOf } from './metabase.js'
import { type PostHogReaderConfig, posthogConfigOf } from './posthog.js'
import { type RevokeSystem, revokeConfigOf } from './revoke-config.js'
import { type SentryReaderConfig, sentryConfigOf } from './sentry.js'

export type AccountsConfig = {
  google: GoogleDirectoryConfig | null
  slack: { botToken: string } | null
  github: GitHubReaderConfig | null
  aws: AwsIdentityConfig | null
  arvore: ArvoreReaderConfig | null
  arvoreExecutor: ArvoreExecutorConfig | null
  metabase: MetabaseReaderConfig | null
  posthog: PostHogReaderConfig | null
  sentry: SentryReaderConfig | null
  hubspot: HubSpotReaderConfig | null
  cloudflare: CloudflareReaderConfig | null
  internal: Partial<Record<InternalUserSystem, InternalUsersConfig>>
  revoke: { systems: RevokeSystem[]; awsDisableFunctionArn: string | null; cloudflareToken: string | null }
  intervalMs: number
}

const pem = (value: string) => value.replace(/\\n/g, '\n')

function googleOf(env: NodeJS.ProcessEnv): GoogleDirectoryConfig | null {
  const { GOOGLE_SERVICE_ACCOUNT_KEY, GOOGLE_DIRECTORY_ADMIN } = env
  if (!GOOGLE_SERVICE_ACCOUNT_KEY || !GOOGLE_DIRECTORY_ADMIN) return null
  const key = JSON.parse(GOOGLE_SERVICE_ACCOUNT_KEY) as ServiceAccountKey
  if (!key.client_email || !key.private_key)
    throw new Error('GOOGLE_SERVICE_ACCOUNT_KEY is not a service account key')
  return { key, admin: GOOGLE_DIRECTORY_ADMIN, customer: env.GOOGLE_DIRECTORY_CUSTOMER || 'my_customer' }
}

function githubOf(env: NodeJS.ProcessEnv): GitHubReaderConfig | null {
  const org = env.GITHUB_READER_ORG
  if (!org) return null
  if (env.GITHUB_READER_APP_ID && env.GITHUB_READER_PRIVATE_KEY)
    return {
      org,
      auth: { kind: 'app', appId: env.GITHUB_READER_APP_ID, privateKey: pem(env.GITHUB_READER_PRIVATE_KEY) },
    }
  if (env.GITHUB_READER_TOKEN) return { org, auth: { kind: 'token', token: env.GITHUB_READER_TOKEN } }
  return null
}

function awsOf(env: NodeJS.ProcessEnv): AwsIdentityConfig | null {
  const identityStoreId = env.AWS_IDENTITY_STORE_ID
  const region = env.AWS_IDENTITY_REGION || env.AWS_REGION
  if (!identityStoreId || !region) return null
  return { identityStoreId, region, roleArn: env.AWS_IDENTITY_READ_ROLE_ARN || null }
}

function internalOf(env: NodeJS.ProcessEnv): AccountsConfig['internal'] {
  const internal: AccountsConfig['internal'] = {}
  for (const system of internalUserSystems) {
    const config = internalUsersConfigOf(system, env)
    if (config) internal[system] = config
  }
  return internal
}

export function loadAccountsConfig(env: NodeJS.ProcessEnv = process.env): AccountsConfig {
  const minutes = Number(env.ACCOUNT_READ_MINUTES || 60)
  if (!Number.isFinite(minutes) || minutes < 5) throw new Error('ACCOUNT_READ_MINUTES must be 5 or more')
  return {
    google: googleOf(env),
    slack: env.SLACK_BOT_TOKEN ? { botToken: env.SLACK_BOT_TOKEN } : null,
    github: githubOf(env),
    aws: awsOf(env),
    arvore: arvoreConfigOf(env),
    arvoreExecutor: arvoreExecutorConfigOf(env),
    metabase: metabaseConfigOf(env),
    posthog: posthogConfigOf(env),
    sentry: sentryConfigOf(env),
    hubspot: hubspotConfigOf(env),
    cloudflare: cloudflareConfigOf(env),
    internal: internalOf(env),
    revoke: revokeConfigOf(env),
    intervalMs: minutes * 60_000,
  }
}
