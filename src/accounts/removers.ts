import type { IdentitystoreClient } from '@aws-sdk/client-identitystore'
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import { ExecutorFailure } from '../access/ports.js'
import { serviceAccountTokens } from '../recruiting/channels/google.js'
import { createAwsReader } from './aws.js'
import { type CloudflareReaderConfig, createCloudflareReader } from './cloudflare.js'
import {
  createGitHubReader,
  GITHUB_API,
  type GitHubReaderConfig,
  githubHeaders,
  installationToken,
} from './github.js'
import { createGoogleReader, type GoogleDirectoryConfig } from './google.js'
import { createHubSpotReader, type HubSpotReaderConfig } from './hubspot.js'
import { type AccountRemover, sendRemoval } from './revoker.js'

export const GOOGLE_WRITE_SCOPE = 'https://www.googleapis.com/auth/admin.directory.user'

export function googleRemover(config: GoogleDirectoryConfig, fetcher: typeof fetch = fetch): AccountRemover {
  const tokens = serviceAccountTokens(config.key, fetcher)
  const admin = config.admin.toLowerCase()
  return {
    reader: createGoogleReader(config, fetcher),
    async remove(account) {
      if (account.emails.some((email) => email.toLowerCase() === admin))
        throw new ExecutorFailure(
          'protected_account',
          'A conta que a Colmeia usa para falar com o Google não é suspensa por aqui.',
        )
      let token: string
      try {
        token = await tokens(config.admin, GOOGLE_WRITE_SCOPE)
      } catch {
        throw new ExecutorFailure('key_refused', 'O Google recusou a permissão de escrita da Colmeia.')
      }
      return sendRemoval(
        'google',
        fetcher,
        `https://admin.googleapis.com/admin/directory/v1/users/${encodeURIComponent(account.id)}`,
        {
          method: 'PATCH',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ suspended: true }),
        },
      )
    },
  }
}

export function githubRemover(
  config: GitHubReaderConfig,
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
): AccountRemover {
  return {
    reader: createGitHubReader(config, fetcher, now),
    async remove(account) {
      if (!account.login) return 'absent'
      let token: string
      try {
        token =
          config.auth.kind === 'token'
            ? config.auth.token
            : await installationToken(config.auth, config.org, fetcher, now, { members: 'write' })
      } catch {
        throw new ExecutorFailure('key_refused', 'O GitHub recusou a permissão de escrita da Colmeia.')
      }
      return sendRemoval(
        'github',
        fetcher,
        `${GITHUB_API}/orgs/${encodeURIComponent(config.org)}/members/${encodeURIComponent(account.login)}`,
        { method: 'DELETE', headers: githubHeaders(token) },
      )
    },
  }
}

export type AwsWriteConfig = {
  identityStoreId: string
  region: string
  disableFunctionArn: string
  readRoleArn: string | null
}

const functionRegion = (arn: string) => arn.split(':')[3] ?? ''

export function awsRemover(
  config: AwsWriteConfig,
  clients: {
    read?: Pick<IdentitystoreClient, 'send'>
    write?: Pick<LambdaClient, 'send'>
  } = {},
): AccountRemover {
  const write = clients.write ?? new LambdaClient({ region: functionRegion(config.disableFunctionArn) })
  return {
    reader: createAwsReader(
      { identityStoreId: config.identityStoreId, region: config.region, roleArn: config.readRoleArn },
      clients.read,
    ),
    async remove(account) {
      let status: unknown
      try {
        const response = await write.send(
          new InvokeCommand({
            FunctionName: config.disableFunctionArn,
            Payload: new TextEncoder().encode(JSON.stringify({ userId: account.id })),
          }),
        )
        if (response.FunctionError || !response.Payload) throw new Error('function failed')
        status = (JSON.parse(new TextDecoder().decode(response.Payload)) as { status?: unknown }).status
      } catch (error) {
        const name = (error as { name?: string }).name
        if (name === 'AccessDeniedException')
          throw new ExecutorFailure('key_refused', 'A AWS recusou a permissão de escrita da Colmeia.')
        throw new ExecutorFailure('remove_failed', 'A AWS não desativou a conta.')
      }
      if (status === 'removed') return 'removed'
      if (status === 'absent') return 'absent'
      if (status === 'refused')
        throw new ExecutorFailure(
          'protected_account',
          'Esta conta é de administrador da AWS, e a saída dela é feita à mão.',
        )
      throw new ExecutorFailure('remove_failed', 'A AWS não desativou a conta.')
    },
  }
}

export function cloudflareRemover(
  config: CloudflareReaderConfig,
  writeToken: string,
  fetcher: typeof fetch = fetch,
): AccountRemover {
  return {
    reader: createCloudflareReader(config, fetcher),
    remove: (account) =>
      sendRemoval(
        'cloudflare',
        fetcher,
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.accountId)}/members/${encodeURIComponent(account.id)}`,
        { method: 'DELETE', headers: { authorization: `Bearer ${writeToken}` } },
      ),
  }
}

export function hubspotRemover(config: HubSpotReaderConfig, fetcher: typeof fetch = fetch): AccountRemover {
  return {
    reader: createHubSpotReader(config, fetcher),
    remove: (account) =>
      sendRemoval(
        'hubspot',
        fetcher,
        `https://api.hubapi.com/settings/v3/users/${encodeURIComponent(account.id)}`,
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${config.token}` },
        },
      ),
  }
}
