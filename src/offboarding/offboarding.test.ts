import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgentActionLog } from '../agents/actions.js'
import { createFakeGateway, type FakeGateway } from '../agents/fake-gateway.js'
import type { ModelCall } from '../agents/gateway.js'
import { SessionStore } from '../auth/sessions.js'
import type { Config } from '../config.js'
import { people } from '../core/fixtures.js'
import { CoreStore } from '../core/store.js'
import type { Person, Role, Viewer } from '../core/types.js'
import type { Pool } from '../db/pool.js'
import { openTestDatabase, testDatabaseUrl } from '../db/test-database.js'
import { createFakeRequestBoard } from '../flows/board.js'
import { requestRef } from '../flows/engine.js'
import { createHandoffActions } from '../flows/handoff.js'
import { createFlowsModule, type FlowsModule } from '../flows/index.js'
import { FlowSlack } from '../flows/slack.js'
import { createFakeCalendar } from '../recruiting/ports.js'
import { createTestVault } from '../security/testing.js'
import { createApp } from '../server/app.js'
import { SlackThreads } from '../slack/threads.js'
import type { SlackMessage } from '../slack/web-api.js'
import { createOffboardingModule, type OffboardingModule } from './index.js'
import type { AccessTaskState } from './service.js'
import { offboardingSlack } from './slack.js'

const config: Config = {
  port: 3000,
  baseUrl: 'https://people.example.com',
  sessionSecret: 'a'.repeat(32),
  google: {
    clientId: 'client-id',
    clientSecret: 'client-secret',
    allowedDomains: ['example.com'],
    callbackPath: '/auth/google/callback',
  },
  roleGrants: {},
}

const person = (
  id: string,
  name: string,
  leaderId: string | null,
  startDate: string | null = null,
): Person => ({
  id,
  name,
  preferredName: null,
  workEmail: `${name.toLowerCase()}@example.com`,
  positionId: null,
  teamId: null,
  leaderId,
  status: 'active',
  startDate,
  endDate: null,
})

const viewer = (personId: string, ...roles: Role[]): Viewer => ({ personId, roles: ['employee', ...roles] })

let clock = new Date('2027-01-11T12:00:00Z')
let granted: { systemId: string; name: string }[] = [
  { systemId: 'github', name: 'Repositório de código' },
  { systemId: 'reading', name: 'Plataforma da Árvore' },
]
let revokeTasks: AccessTaskState[] = []
const techBotAsks: { email: string; githubLogin: string | null }[] = []
let techBotSystems: { system: string; state: 'has_access' | 'not_checked' | 'revoked' }[] = []
const revocationApprovals: { personId: string; approvedBy: string }[] = []

describe.skipIf(!testDatabaseUrl)('offboarding flow', () => {
  let pool: Pool
  let close: () => Promise<void>
  let core: CoreStore
  let gateway: FakeGateway
  let flows: FlowsModule
  let offboarding: OffboardingModule
  let app: ReturnType<typeof createApp>
  let calendar: ReturnType<typeof createFakeCalendar>
  let sessions: SessionStore
  let actions: AgentActionLog
  const cookies = new Map<string, string>()

  const call = async (as: string, method: string, path: string, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers: { cookie: cookies.get(as) ?? '', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, body: await response.json().catch(() => null) }
  }

  const board = createFakeRequestBoard()
  const payrollDms: { userId: string; text: string }[] = []

  const stepsOf = async (id: string) =>
    Object.fromEntries((await flows.engine.stepsOf(id)).map((step) => [step.key, step]))

  beforeAll(async () => {
    const db = await openTestDatabase()
    pool = db.pool
    close = db.close
    core = new CoreStore(pool, await createTestVault(pool))
    sessions = new SessionStore(pool, () => clock.getTime())
    await core.upsertPerson(person(people.ceo, 'Ana', null))
    await core.upsertPerson(person(people.director, 'Diana', people.ceo))
    await core.upsertPerson(person(people.manager, 'Marcos', people.director))
    await core.upsertPerson(person(people.analyst, 'Lara', people.manager, '2023-03-01'))
    await core.upsertPerson(person(people.peer, 'Pedro', people.manager, '2026-06-01'))
    await core.upsertPerson(person(people.peopleTeam, 'Luana', people.ceo))
    await core.upsertPerson(person(people.payroll, 'Paula', people.ceo))
    await sessions.grantRole(people.peopleTeam, 'people_team')
    await sessions.grantRole(people.payroll, 'payroll')
    for (const id of [
      people.manager,
      people.director,
      people.analyst,
      people.peer,
      people.peopleTeam,
      people.payroll,
    ]) {
      cookies.set(id, `colmeia_session=${(await sessions.create(id)).token}`)
    }
    gateway = createFakeGateway({
      offboarding_exit: {
        exitType: 'Demissão pela empresa',
        reason: 'Reestruturação do time',
        lastDay: null,
        notice: 'paid',
      },
      offboarding_conversation: {
        points: ['Conte a decisão com clareza.', 'Diga o último dia.', 'Explique os próximos passos.'],
      },
    })
    gateway.answer('flow_plan', (planCall: ModelCall<unknown>) => ({
      templateId: /Template (\S+) "Desligamento"/.exec(planCall.prompt)?.[1] ?? '',
      templateReason: 'Desligamento CLT.',
      summary: 'Desligamento com aviso indenizado.',
      skip: [],
      missing: [],
    }))
    flows = createFlowsModule({ pool, core, gateway, now: () => clock, timeZone: 'America/Sao_Paulo' })
    calendar = createFakeCalendar()
    actions = new AgentActionLog(pool)
    offboarding = createOffboardingModule({
      roles: sessions,
      engine: flows.engine,
      core,
      gateway,
      actions,
      calendar,
      access: {
        personAccess: async () => ({ pending: [], granted }),
        openTasksFor: async () => revokeTasks,
        approveRevocations: async (personId, approvedBy) => {
          revocationApprovals.push({ personId, approvedBy })
          return { done: 0, failed: 0 }
        },
      },
      techBot: {
        bot: {
          ask: async (target) => {
            techBotAsks.push(target)
            return `thread-${techBotAsks.length}`
          },
          result: async () => ({ audited: true, systems: techBotSystems, manual: [] }),
        },
        githubLogin: async () => 'lara-dev',
      },
      timeZone: 'America/Sao_Paulo',
    })
    flows.engine.addActions(
      'offboarding',
      offboarding.service.withRevocationApproval(
        createHandoffActions(
          {
            core,
            steps: (requestId) => flows.engine.stepsOf(requestId),
            roles: sessions,
            board,
            itBoard: 'it',
            direct: {
              userByEmail: async (email) => `U-${email}`,
              direct: async (userId, message) => {
                payrollDms.push({ userId, text: message.text })
                return { channel: `D-${userId}`, ts: `${payrollDms.length}.0` }
              },
            },
            timeZone: 'America/Sao_Paulo',
          },
          'offboarding',
        ),
      ),
    )
    app = createApp({ config, core, sessions, flows, offboarding })
    expect(await flows.engine.seedStarters()).toBe(1)
  })

  afterAll(async () => {
    await close()
  })

  it('runs an offboarding from the leader request to the last day, with the person kept out until the conversation', async () => {
    const text = 'Preciso desligar a Lara por reestruturação do time, com aviso indenizado.'
    expect(
      (
        await call(people.peer, 'POST', '/api/flows/requests', {
          kind: 'offboarding',
          personId: people.analyst,
          text,
        })
      ).status,
    ).toBe(403)
    const opened = await call(people.manager, 'POST', '/api/flows/requests', {
      kind: 'offboarding',
      personId: people.analyst,
      text,
    })
    expect(opened.status).toBe(201)
    const id = opened.body.request.id as string
    expect(opened.body.request).toMatchObject({
      status: 'awaiting_plan_approval',
      subjectRef: `offboarding:${people.analyst}`,
    })
    expect((await call(people.analyst, 'GET', `/api/flows/requests/${id}`)).status).toBe(404)
    expect((await call(people.analyst, 'GET', '/api/flows/requests')).body.requests).toEqual([])
    expect((await call(people.director, 'GET', `/api/flows/requests/${id}`)).status).toBe(200)

    expect((await call(people.peopleTeam, 'POST', `/api/flows/requests/${id}/plan/approve`)).status).toBe(200)
    let steps = await stepsOf(id)
    expect(steps.exit).toMatchObject({
      status: 'awaiting_approval',
      output: { lastDay: '2027-01-18', notice: { kind: 'paid', days: 39 }, approvedBy: null },
    })
    const readable = JSON.stringify(await call(people.manager, 'GET', `/api/flows/requests/${id}`))
    expect(readable).not.toContain('Reestruturação do time')
    expect(readable).not.toContain('Demissão pela empresa')
    expect(JSON.stringify(await actions.list(requestRef(id)))).not.toContain('Reestruturação')

    expect((await call(people.manager, 'GET', `/api/offboarding/${id}`)).status).toBe(403)
    const forPayroll = await call(people.payroll, 'GET', `/api/offboarding/${id}`)
    expect(forPayroll.body).toMatchObject({
      exitType: 'Demissão pela empresa',
      reason: 'Reestruturação do time',
      lastDay: '2027-01-18',
      approved: false,
      payBy: '2027-01-28',
    })
    expect(forPayroll.body.severance).toContain('Multa de 40% do FGTS')
    expect(
      (await call(people.payroll, 'PUT', `/api/offboarding/${id}/exit`, { lastDay: '2027-01-29' })).status,
    ).toBe(403)
    const corrected = await call(people.peopleTeam, 'PUT', `/api/offboarding/${id}/exit`, {
      lastDay: '2027-01-29',
      reason: 'Fim do projeto em que trabalhava',
    })
    expect(corrected.body).toMatchObject({
      lastDay: '2027-01-29',
      reason: 'Fim do projeto em que trabalhava',
    })
    expect(
      (await call(people.peopleTeam, 'PUT', `/api/offboarding/${id}/exit`, { lastDay: 'soon' })).status,
    ).toBe(422)

    expect((await call(people.manager, 'POST', `/api/flows/requests/${id}/steps/exit/approve`)).status).toBe(
      403,
    )
    expect(
      (await call(people.peopleTeam, 'POST', `/api/flows/requests/${id}/steps/exit/approve`)).status,
    ).toBe(200)
    expect((await flows.engine.requestOf(id))?.anchorDate).toBe('2027-01-29')
    steps = await stepsOf(id)
    expect(steps.exit?.output).toMatchObject({ approvedBy: people.peopleTeam })
    expect(steps.conversation).toMatchObject({ status: 'waiting', assigneeId: people.manager })
    expect(steps.conversation?.output).toMatchObject({ points: expect.any(Array) })
    expect(JSON.stringify(steps.conversation?.output)).toContain('Diga o último dia.')
    expect(steps.exit_interview).toMatchObject({ status: 'waiting' })
    expect(calendar.events).toHaveLength(0)
    expect(steps.end).toMatchObject({ status: 'pending', runsOn: '2027-01-29' })
    expect(steps.revoke).toMatchObject({
      status: 'waiting',
      note: 'Espera conversa de desligamento para preparar o pedido.',
    })

    expect(
      (await call(people.manager, 'POST', `/api/flows/requests/${id}/steps/conversation/complete`, {}))
        .status,
    ).toBe(200)
    clock = new Date('2027-01-11T13:30:00Z')
    await flows.engine.tick()
    steps = await stepsOf(id)
    expect(steps.exit_interview).toMatchObject({ status: 'done' })
    expect(steps.payroll_conversation).toMatchObject({ status: 'done' })
    expect(steps.payroll_conversation?.note).toContain('Conversa de desligamento com o DP em')
    expect(calendar.events).toHaveLength(2)
    expect(calendar.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'Conversa de desligamento com o DP · Lara',
          organizerPersonId: people.payroll,
          attendeePersonIds: [people.payroll, people.analyst],
        }),
        expect.objectContaining({
          title: 'Entrevista de saída · Lara',
          startsAt: '2027-01-27T18:00:00.000Z',
          organizerPersonId: people.peopleTeam,
          attendeePersonIds: [people.peopleTeam, people.analyst],
        }),
      ]),
    )
    clock = new Date('2027-01-11T15:00:00Z')
    await flows.engine.tick()
    expect(calendar.events).toHaveLength(2)
    steps = await stepsOf(id)
    expect(steps.inform).toMatchObject({ status: 'awaiting_approval' })
    const informDraft = JSON.stringify(steps.inform?.output)
    expect(informDraft).toContain('Oi, Lara.')
    expect(informDraft).toContain('Entrevista de saída')
    expect(informDraft).not.toContain('Reestruturação')
    expect(informDraft).not.toContain('Demissão')
    await flows.engine.approveStep(viewer(people.peopleTeam, 'people_team'), id, 'inform')
    expect(payrollDms.map((dm) => dm.userId)).toEqual(['U-lara@example.com'])
    expect(payrollDms[0]?.text).toContain('Seus próximos passos até 29/1')
    payrollDms.length = 0
    steps = await stepsOf(id)
    for (const key of ['revoke', 'benefits', 'leitura_exit'])
      expect(steps[key]?.status).toBe('awaiting_approval')
    expect(steps.leitura_exit?.note).toContain('backoffice da Leitura')
    expect(JSON.stringify(steps.leitura_exit?.output)).toContain('Ex Galhos')
    expect(board.cards).toHaveLength(0)
    expect(payrollDms).toHaveLength(0)
    const payrollViewer = viewer(people.peopleTeam, 'people_team')
    expect(revocationApprovals).toHaveLength(0)
    await flows.engine.approveStep(payrollViewer, id, 'revoke')
    expect(revocationApprovals).toEqual([{ personId: people.analyst, approvedBy: people.peopleTeam }])
    await flows.engine.approveStep(payrollViewer, id, 'benefits')
    await flows.engine.approveStep(payrollViewer, id, 'leitura_exit')
    expect(board.cards).toHaveLength(0)
    expect(payrollDms.map((dm) => dm.userId)).toEqual(['U-paula@example.com'])
    expect(payrollDms[0]?.text).toContain('cancelar Woba e Gympass')
    steps = await stepsOf(id)
    expect(steps.revoke).toMatchObject({ status: 'waiting', note: 'Aprovado. Lembro em 28/2.' })
    for (const key of ['documents', 'equipment']) {
      expect(steps[key]).toMatchObject({ status: 'waiting' })
      expect(
        (await call(people.peopleTeam, 'POST', `/api/flows/requests/${id}/steps/${key}/complete`, {})).status,
      ).toBe(200)
    }

    clock = new Date('2027-01-29T20:00:00Z')
    await flows.engine.tick()
    expect((await stepsOf(id)).end).toMatchObject({ status: 'waiting' })
    expect((await core.getPerson(people.analyst))?.status).toBe('active')

    techBotSystems = [
      { system: 'GitHub', state: 'has_access' },
      { system: 'Pritunl', state: 'not_checked' },
    ]
    revokeTasks = [
      { systemId: 'github', action: 'revoke', state: 'open', error: null },
      { systemId: 'reading', action: 'revoke', state: 'error', error: 'A plataforma recusou a conta' },
    ]
    clock = new Date('2027-01-29T21:30:00Z')
    await flows.engine.tick()
    expect(await core.getPerson(people.analyst)).toMatchObject({
      status: 'offboarded',
      endDate: '2027-01-29',
    })
    const events = await core.listEvents(viewer(people.peopleTeam, 'people_team'), people.analyst)
    expect(events.filter((event) => event.type === 'offboarded')).toHaveLength(1)
    steps = await stepsOf(id)
    expect(steps.end).toMatchObject({
      status: 'waiting',
      note: 'Vínculo encerrado. Falta revogar: Repositório de código, Plataforma da Árvore (A plataforma recusou a conta). No bot de saída da engenharia, falta revogar: GitHub. A aprovação é no #offboarding-tech. O bot não conseguiu conferir: Pritunl.',
    })
    expect(techBotAsks).toEqual([{ email: 'lara@example.com', githubLogin: 'lara-dev' }])
    expect(steps.severance).toMatchObject({ status: 'awaiting_approval', output: { payBy: '2027-02-08' } })

    granted = []
    clock = new Date('2027-01-29T22:30:00Z')
    await flows.engine.tick()
    expect((await stepsOf(id)).end).toMatchObject({
      status: 'waiting',
      note: 'Vínculo encerrado. Falta fechar a revogação em Acessos. No bot de saída da engenharia, falta revogar: GitHub. A aprovação é no #offboarding-tech. O bot não conseguiu conferir: Pritunl.',
    })
    revokeTasks = []
    clock = new Date('2027-01-29T23:30:00Z')
    await flows.engine.tick()
    expect((await stepsOf(id)).end).toMatchObject({
      status: 'waiting',
      note: 'Vínculo encerrado e os acessos da Colmeia revogados. No bot de saída da engenharia, falta revogar: GitHub. A aprovação é no #offboarding-tech. O bot não conseguiu conferir: Pritunl.',
    })
    techBotSystems = [
      { system: 'GitHub', state: 'revoked' },
      { system: 'Pritunl', state: 'not_checked' },
    ]
    clock = new Date('2027-01-30T00:30:00Z')
    await flows.engine.tick()
    expect((await stepsOf(id)).end).toMatchObject({
      status: 'done',
      output: { techBotThread: 'thread-1', techBot: techBotSystems },
    })
    expect(techBotAsks).toHaveLength(1)
    expect(
      (await call(people.manager, 'POST', `/api/flows/requests/${id}/steps/severance/approve`)).status,
    ).toBe(403)
    expect(
      (
        await call(people.payroll, 'POST', `/api/flows/requests/${id}/steps/severance/reject`, {
          reason: 'O aviso foi trabalhado, não indenizado.',
        })
      ).status,
    ).toBe(200)
    expect((await stepsOf(id)).severance).toMatchObject({
      status: 'waiting',
      output: { adjust: { text: 'O aviso foi trabalhado, não indenizado.', corrected: false } },
    })
    const asked = await call(people.payroll, 'GET', `/api/offboarding/${id}`)
    expect(asked.body.adjust).toBe('O aviso foi trabalhado, não indenizado.')
    await flows.engine.tick()
    expect((await stepsOf(id)).severance?.status).toBe('waiting')
    const fixed = await call(people.peopleTeam, 'PUT', `/api/offboarding/${id}/exit`, {
      notice: { kind: 'worked', days: 30 },
    })
    expect(fixed.status).toBe(200)
    expect(fixed.body.severance).not.toContain('Aviso prévio indenizado de 39 dias')
    expect((await stepsOf(id)).severance).toMatchObject({
      status: 'awaiting_approval',
      output: { adjust: null, payBy: '2027-02-08' },
    })
    expect((await call(people.payroll, 'GET', `/api/offboarding/${id}`)).body.adjust).toBeNull()
    expect(
      (await call(people.payroll, 'POST', `/api/flows/requests/${id}/steps/severance/approve`)).status,
    ).toBe(200)
    expect(await flows.engine.requestOf(id)).toMatchObject({ status: 'running' })
    clock = new Date('2027-02-01T13:00:00Z')
    await flows.engine.tick()
    expect((await stepsOf(id)).benefits?.status).toBe('done')
    expect(payrollDms.at(-1)?.text).toContain('Lembrete: os benefícios e o app da Árvore de Lara')
    clock = new Date('2027-02-28T13:00:00Z')
    await flows.engine.tick()
    expect(board.cards).toHaveLength(0)
    expect(payrollDms.at(-1)).toEqual({
      userId: 'U-luana@example.com',
      text: 'Lembrete: hoje faz 30 dias da saída de Lara. Pode excluir o Gmail.',
    })
    expect((await stepsOf(id)).revoke).toMatchObject({
      status: 'done',
      note: 'Lembrete mandado para Gente, no Slack.',
    })
    expect(await flows.engine.requestOf(id)).toMatchObject({ status: 'done' })
    expect(
      await core.readField(viewer(people.peopleTeam, 'people_team'), people.analyst, 'exit_type', 'test'),
    ).toBe('Demissão pela empresa')
    expect(
      await core.readField(viewer(people.peopleTeam, 'people_team'), people.analyst, 'exit_reason', 'test'),
    ).toBe('Fim do projeto em que trabalhava')
  })

  it('opens one offboarding per person when a leader asks for several at once', async () => {
    clock = new Date('2027-02-01T10:00:00Z')
    const first = '00000000-0000-4000-8000-0000000000b1'
    const second = '00000000-0000-4000-8000-0000000000b2'
    await core.upsertPerson(person(first, 'Bia', people.manager, '2024-01-10'))
    await core.upsertPerson(person(second, 'Caio', people.analyst, '2024-02-10'))
    const text = 'Reestruturação do time, último dia no fim do mês.'
    expect(
      (await call(people.peer, 'POST', '/api/offboarding/requests', { personIds: [first], text })).body,
    ).toEqual({
      created: [],
      failed: [{ personId: first, error: 'forbidden' }],
    })
    expect(
      (await call(people.manager, 'POST', '/api/offboarding/requests', { personIds: [first, first], text }))
        .status,
    ).toBe(422)
    const many = await call(people.director, 'POST', '/api/offboarding/requests', {
      personIds: [first, second, people.director],
      text,
    })
    expect(many.status).toBe(201)
    expect(many.body.created.map((item: { personId: string }) => item.personId)).toEqual([first, second])
    expect(many.body.failed).toEqual([{ personId: people.director, error: 'forbidden' }])
    const again = await call(people.director, 'POST', '/api/offboarding/requests', {
      personIds: [first],
      text,
    })
    expect(again.body.created[0].requestId).toBe(many.body.created[0].requestId)
    for (const { requestId } of many.body.created as { requestId: string }[]) {
      expect(await flows.engine.requestOf(requestId)).toMatchObject({
        kind: 'offboarding',
        requestText: text,
      })
      await call(people.peopleTeam, 'POST', `/api/flows/requests/${requestId}/cancel`, {
        reason: 'Teste em lote',
      })
    }
  })

  it('ends the contract at approval when the exit is for just cause', async () => {
    clock = new Date('2027-02-01T11:00:00Z')
    const id = '00000000-0000-4000-8000-0000000000c1'
    await core.upsertPerson(person(id, 'Rui', people.manager, '2025-03-03'))
    gateway.answer('offboarding_exit', () => ({
      exitType: 'Demissão por justa causa',
      reason: 'Falta grave',
      lastDay: null,
      notice: null,
    }))
    const opened = await call(people.peopleTeam, 'POST', '/api/flows/requests', {
      kind: 'offboarding',
      personId: id,
      text: 'Desligamento do Rui por justa causa.',
    })
    const requestId = opened.body.request.id as string
    await call(people.peopleTeam, 'POST', `/api/flows/requests/${requestId}/plan/approve`)
    let steps = await stepsOf(requestId)
    expect(steps.exit?.output).toMatchObject({
      lastDay: '2027-02-01',
      notice: { kind: 'none', days: 0 },
      immediate: true,
    })
    const details = await call(people.payroll, 'GET', `/api/offboarding/${requestId}`)
    expect(details.body.severance).toEqual([
      'Saldo de salário',
      'Férias vencidas, com um terço',
      'Sem 13º proporcional, aviso prévio, multa ou saque do FGTS',
    ])
    await call(people.peopleTeam, 'POST', `/api/flows/requests/${requestId}/steps/exit/approve`)
    await call(people.manager, 'POST', `/api/flows/requests/${requestId}/steps/conversation/complete`, {})
    await flows.engine.tick()
    expect(await core.getPerson(id)).toMatchObject({ status: 'offboarded', endDate: '2027-02-01' })
    steps = await stepsOf(requestId)
    expect(steps.end?.status).not.toBe('pending')
    await flows.engine.cancel(viewer(people.peopleTeam, 'people_team'), requestId, 'Teste de justa causa')
    gateway.answer('offboarding_exit', () => ({
      exitType: 'Demissão pela empresa',
      reason: 'Reestruturação do time',
      lastDay: null,
      notice: 'paid',
    }))
  })

  it('clears the exit fields when the people team cancels before the last day', async () => {
    clock = new Date('2027-02-01T12:00:00Z')
    const opened = await call(people.peopleTeam, 'POST', '/api/flows/requests', {
      kind: 'offboarding',
      personId: people.peer,
      text: 'Desligamento do Pedro por fim de contrato.',
    })
    const id = opened.body.request.id as string
    await call(people.peopleTeam, 'POST', `/api/flows/requests/${id}/plan/approve`)
    const peopleTeam = viewer(people.peopleTeam, 'people_team')
    expect(await core.readField(peopleTeam, people.peer, 'exit_type', 'test')).toBe('Demissão pela empresa')
    expect(
      (await call(people.peopleTeam, 'POST', `/api/flows/requests/${id}/cancel`, { reason: 'Ficou no time' }))
        .status,
    ).toBe(200)
    expect(await core.readField(peopleTeam, people.peer, 'exit_type', 'test')).toBeNull()
    expect(await core.readField(peopleTeam, people.peer, 'exit_reason', 'test')).toBeNull()
  })

  it('takes the request in Slack and asks each approver in a direct message', async () => {
    clock = new Date('2027-02-02T12:00:00Z')
    await core.upsertPerson(
      person('00000000-0000-4000-8000-00000000000a', 'Bruno', people.manager, '2025-05-05'),
    )
    const bruno = '00000000-0000-4000-8000-00000000000a'
    const direct: { userId: string; message: SlackMessage }[] = []
    const threads = new SlackThreads(pool)
    const door = offboardingSlack({
      service: offboarding.service,
      engine: flows.engine,
      core,
      gateway,
      actions,
      viewerOf: (id) => sessions.viewerOf(id),
    })
    const flowSlack = new FlowSlack({
      engine: flows.engine,
      core,
      direct: {
        userByEmail: async (email) => `U-${email}`,
        direct: async (userId, message) => {
          direct.push({ userId, message })
          return { channel: `D-${userId}`, ts: `${direct.length}.000` }
        },
      },
      threads,
      roles: sessions,
      kinds: [door.kind],
    })
    const steps = flowSlack.handler()
    gateway.answer('flow_slack_person', (pickCall: ModelCall<unknown>) => ({
      personId: pickCall.prompt.includes('Bruno') && !pickCall.prompt.includes('Luana') ? bruno : null,
    }))
    const manager = viewer(people.manager)
    await expect(door.handler.start(viewer(people.peer), 'Quero desligar o Bruno')).rejects.toThrow()
    expect(door.handler.failure(new Error('x'))).toBeNull()

    const started = await door.handler.start(manager, 'Quero desligar o Bruno, ele vai sair por acordo.')
    expect(started.subjectRef).toBe(`offboarding:${bruno}`)
    expect(started.messages[0]?.text).toContain('Abri o pedido de desligamento de Bruno')
    const request = (await flows.engine.ofPerson('offboarding', bruno))[0]
    expect(request).toMatchObject({ source: 'slack', requestedBy: people.manager })
    const id = request?.id as string

    expect(await flowSlack.dispatch()).toBe(1)
    expect(direct[0]?.userId).toBe('U-luana@example.com')
    expect(direct[0]?.message.text).toContain('Espera a sua aprovação: Plano.')
    expect(await flowSlack.dispatch()).toBe(0)
    const planRef = `flowstep:${id}:plan:0:${people.peopleTeam}`
    const luana = viewer(people.peopleTeam, 'people_team')
    expect(await steps.choose(viewer(people.payroll, 'payroll'), planRef, 'approve')).toMatchObject({
      status: 'asked',
    })
    const approvedPlan = await steps.choose(luana, planRef, 'approve')
    expect(approvedPlan).toMatchObject({
      status: 'closed',
      replace: { text: expect.stringContaining('Aprovado') },
    })

    expect(await flowSlack.dispatch()).toBe(1)
    const exitMessage = direct[1]?.message.text ?? ''
    expect(exitMessage).toContain('Tipo: Demissão pela empresa')
    expect(exitMessage).toContain('Motivo: Reestruturação do time')
    expect(direct.map((item) => item.userId)).not.toContain('U-bruno@example.com')
    const exitRef = `flowstep:${id}:exit:1:${people.peopleTeam}`
    expect(await steps.choose(luana, exitRef, 'reject')).toMatchObject({ status: 'reason' })
    await threads.markNotified(exitRef, 'reason')
    expect(await steps.awaitingReply(exitRef)).toBe(true)
    gateway.answer('offboarding_exit', {
      exitType: 'Acordo entre as partes',
      reason: 'Acordo para sair',
      lastDay: '2027-03-05',
      notice: 'worked',
    })
    expect(
      await steps.reply(luana, exitRef, 'É acordo entre as partes, último dia 5 de março'),
    ).toMatchObject({
      status: 'closed',
    })
    const redrafted = (await flows.engine.stepsOf(id)).find((step) => step.key === 'exit')
    expect(redrafted).toMatchObject({
      status: 'awaiting_approval',
      attempts: 2,
      output: { lastDay: '2027-03-05' },
    })
    expect(await flowSlack.dispatch()).toBe(1)
    expect(direct[2]?.message.text).toContain('Tipo: Acordo entre as partes')

    expect(await door.handler.update(started.subjectRef, started.status)).toMatchObject({
      status: 'exit:2027-03-05',
      messages: [{ text: expect.stringContaining('último dia em 5/3') }],
    })
    await steps.choose(luana, `flowstep:${id}:exit:2:${people.peopleTeam}`, 'approve')
    expect(await flowSlack.dispatch()).toBe(3)
    const conversation = direct[3]
    expect(conversation?.userId).toBe('U-marcos@example.com')
    expect(conversation?.message.text).toContain('Roteiro para a conversa:')
    expect(direct.slice(4).map((item) => item.message.text)).toEqual([
      expect.stringContaining(
        'Com você: Documentos do desligamento.\nCarta de aviso, exame demissional e termo de rescisão\nPrazo: 4/3.',
      ),
      expect.stringContaining('Com você: Devolução de equipamentos.\nPrazo: 5/3.'),
    ])
    const conversationRef = `flowstep:${id}:conversation:1:${people.manager}`
    expect(await steps.choose(manager, conversationRef, 'complete')).toMatchObject({ status: 'closed' })
    expect((await flows.engine.stepsOf(id)).find((step) => step.key === 'conversation')?.status).toBe('done')
    expect(await steps.update(conversationRef, 'asked')).toMatchObject({ status: 'closed' })
  })
})
