import { createHash } from 'node:crypto'
import { z } from 'zod'
import { zonedTime } from '../admission/time.js'
import { type AgentActionLog, runAgentStep } from '../agents/actions.js'
import type { ModelGateway } from '../agents/gateway.js'
import { FieldReadDenied } from '../core/fields.js'
import type { CoreStore } from '../core/store.js'
import type { Person, Viewer } from '../core/types.js'
import {
  type ActionContext,
  type ActionResult,
  type FlowAction,
  type FlowEngine,
  FlowError,
  type KindAgent,
  requestRef,
} from '../flows/engine.js'
import { addDays, type FlowRequest, type FlowStep, finishedStep } from '../flows/model.js'
import type { Calendar } from '../recruiting/ports.js'
import {
  defaultNotice,
  type ExitOutput,
  type ExitPatch,
  type ExitType,
  endOutputSchema,
  endsAtApproval,
  exitNote,
  exitOutputSchema,
  exitTypeSchema,
  MAX_WORKED_NOTICE_DAYS,
  type ManyRequest,
  noticeDays,
  OFFBOARDING_PREFIX,
  payBy,
  proposedLastDay,
  severanceItems,
  severanceOutputSchema,
  shortDate,
  splitNotice,
} from './model.js'
import {
  type ExitReading,
  exitPrompt,
  exitReadingSchema,
  exitSystem,
  fallbackScript,
  scriptPrompt,
  scriptSchema,
  scriptSystem,
} from './prompts.js'
import { offboardingStarters } from './starters.js'
import type { TechBot, TechBotSystem } from './tech-bot.js'

export type AccessTaskState = {
  systemId: string
  action: 'grant' | 'revoke'
  state: 'open' | 'running' | 'done' | 'error'
  error: string | null
}

export type AccessState = {
  personAccess(
    personId: string,
  ): Promise<{ pending: { name: string }[]; granted: { systemId: string; name: string }[] }>
  openTasksFor(personId: string): Promise<AccessTaskState[]>
  approveRevocations(personId: string, approvedBy: string): Promise<{ done: number; failed: number }>
}

export type RoleHolders = { holders(role: 'payroll' | 'people_team'): Promise<string[]> }

export type TechBotAccess = { bot: TechBot; githubLogin(person: Person): Promise<string | null> }

type TechBotStatus = {
  thread: string | null
  askedAt: string | null
  systems: TechBotSystem[]
  note: string
  blocking: boolean
}

const BOT_ASK_AGAIN_MS = 24 * 60 * 60 * 1000

const BOT_PENDING = new Set<TechBotSystem['state']>(['has_access', 'likely', 'failed'])

export type OffboardingDeps = {
  roles?: RoleHolders
  engine: FlowEngine
  core: CoreStore
  gateway: ModelGateway
  actions: AgentActionLog
  calendar: Calendar
  access?: AccessState
  techBot?: TechBotAccess
  timeZone?: string
  maxWorkedNoticeDays?: number
}

export type OffboardingErrorCode = 'not_found' | 'forbidden' | 'invalid_state' | 'invalid_input'

export class OffboardingError extends Error {
  constructor(
    readonly code: OffboardingErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'OffboardingError'
  }
}

export type ManyRequestResult = {
  created: { personId: string; requestId: string }[]
  failed: { personId: string; error: string }[]
}

export type OffboardingDetails = {
  requestId: string
  person: { id: string; name: string }
  exitType: string | null
  reason: string | null
  lastDay: string | null
  notice: ExitOutput['notice'] | null
  approved: boolean
  payBy: string | null
  severance: string[]
  adjust: string | null
  maxWorkedNotice: number
}

const bookedSchema = z.object({
  meetings: z.array(
    z.object({
      key: z.string(),
      title: z.string(),
      startsAt: z.string(),
      endsAt: z.string(),
      hostId: z.string(),
      eventId: z.string(),
    }),
  ),
})
type BookedMeeting = z.infer<typeof bookedSchema>['meetings'][number]

const AGENT = 'offboarding'
const PURPOSE = 'offboarding'
const HOUR = 60 * 60 * 1000
const END_OF_DAY = '18:00'

const firstName = (person: Person) =>
  (person.preferredName ?? person.name).trim().split(/\s+/)[0] ?? person.name
const byAction = (steps: readonly FlowStep[], action: string) =>
  steps.find((step) => step.definition.action === action)

function eventId(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export class OffboardingService {
  readonly timeZone: string
  private readonly maxWorkedNotice: number

  constructor(private readonly deps: OffboardingDeps) {
    this.timeZone = deps.timeZone ?? 'America/Sao_Paulo'
    this.maxWorkedNotice = deps.maxWorkedNoticeDays ?? MAX_WORKED_NOTICE_DAYS
  }

  withRevocationApproval(actions: readonly FlowAction[]): FlowAction[] {
    const access = this.deps.access
    if (!access) return [...actions]
    return actions.map((action) =>
      action.key !== 'request_revoke'
        ? action
        : {
            ...action,
            async approved(ctx) {
              if (ctx.request.personId) await access.approveRevocations(ctx.request.personId, ctx.approverId)
              return action.approved?.(ctx)
            },
          },
    )
  }

  agent(): KindAgent {
    return {
      kind: 'offboarding',
      starters: offboardingStarters,
      confidential: true,
      subject: (request) => this.describe(request),
      subjectFor: (viewer, personId) => this.subjectFor(viewer, personId),
      cancelled: (request) => this.cancelled(request),
      actions: [
        {
          key: 'draft_exit',
          name: 'Propor tipo, motivo e último dia',
          run: (ctx) => this.draftExit(ctx),
          approved: (ctx) => this.approveExit(ctx),
        },
        {
          key: 'prepare_conversation',
          name: 'Preparar a conversa da liderança',
          run: (ctx) => this.prepareConversation(ctx),
        },
        {
          key: 'schedule_exit_interview',
          name: 'Marcar a entrevista de saída',
          run: (ctx) => this.scheduleExitInterview(ctx),
        },
        { key: 'end_contract', name: 'Encerrar o vínculo e os acessos', run: (ctx) => this.endContract(ctx) },
        { key: 'prepare_severance', name: 'Preparar a rescisão', run: (ctx) => this.prepareSeverance(ctx) },
      ],
    }
  }

  async requestMany(viewer: Viewer, input: ManyRequest): Promise<ManyRequestResult> {
    const result: ManyRequestResult = { created: [], failed: [] }
    for (const personId of input.personIds) {
      if (personId === viewer.personId) {
        result.failed.push({ personId, error: 'forbidden' })
        continue
      }
      try {
        const request = await this.deps.engine.startFromViewer(viewer, {
          kind: 'offboarding',
          text: input.text,
          personId,
          source: 'web',
        })
        result.created.push({ personId, requestId: request.id })
      } catch (error) {
        if (!(error instanceof FlowError)) throw error
        result.failed.push({ personId, error: error.code })
      }
    }
    return result
  }

  async subjectFor(viewer: Viewer, personId: string | null): Promise<string> {
    if (!personId) throw new FlowError('invalid_input', 'an offboarding names the person who leaves')
    const person = await this.deps.core.getPerson(personId)
    if (!person || person.status === 'offboarded') throw new FlowError('not_found', 'person not found')
    const allowed =
      viewer.roles.includes('people_team') ||
      viewer.personId === personId ||
      (await this.deps.core.isLeaderOf(viewer.personId, personId))
    if (!allowed) {
      throw new FlowError(
        'forbidden',
        'only the person, their leaders or the people team ask for an offboarding',
      )
    }
    return `${OFFBOARDING_PREFIX}${personId}`
  }

  private async describe(request: FlowRequest): Promise<string> {
    if (!request.personId) return ''
    const { core } = this.deps
    const person = await core.getPerson(request.personId)
    if (!person) return ''
    const [positions, teams] = await Promise.all([core.listPositions(), core.listTeams()])
    return [
      `status ${person.status}`,
      person.positionId
        ? `position ${positions.find((p) => p.id === person.positionId)?.title ?? 'unknown'}`
        : '',
      person.teamId ? `team ${teams.find((t) => t.id === person.teamId)?.name ?? 'unknown'}` : '',
      person.startDate ? `start date ${person.startDate}` : '',
      request.requestedBy === person.id ? 'the person asked to leave' : 'a leader or the people team asked',
    ]
      .filter(Boolean)
      .join('; ')
  }

  private async requirePerson(request: FlowRequest): Promise<Person> {
    if (!request.personId) throw new Error('the offboarding has no person')
    const person = await this.deps.core.getPerson(request.personId)
    if (!person) throw new Error('the person of the offboarding is gone')
    return person
  }

  private async exitOf(requestId: string): Promise<{ step: FlowStep; output: ExitOutput } | undefined> {
    const step = byAction(await this.deps.engine.stepsOf(requestId), 'draft_exit')
    const parsed = step ? exitOutputSchema.safeParse(step.output) : undefined
    return step && parsed?.success ? { step, output: parsed.data } : undefined
  }

  private async approvedExit(requestId: string): Promise<ExitOutput> {
    const exit = await this.exitOf(requestId)
    if (exit?.step.status !== 'done') throw new Error('the exit is not approved yet')
    return exit.output
  }

  private async readExit(
    ctx: ActionContext,
    person: Person,
  ): Promise<{ reading: ExitReading; failed: boolean }> {
    try {
      const reading = await runAgentStep(this.deps.gateway, this.deps.actions, {
        agent: AGENT,
        action: 'draft_exit',
        subjectRef: requestRef(ctx.request.id),
        recordedInput: { feedback: ctx.step.feedback !== null, lessons: ctx.lessons.length },
        recordedOutput: (answer) => ({
          exitType: answer.exitType !== null,
          reason: answer.reason !== null,
          lastDay: answer.lastDay,
          notice: answer.notice,
        }),
        call: {
          feature: 'offboarding_exit',
          system: exitSystem,
          prompt: exitPrompt({
            today: ctx.today,
            text: ctx.request.requestText,
            requestedBySelf: ctx.request.requestedBy === person.id,
            feedback: ctx.step.feedback,
            lessons: ctx.lessons,
          }),
          schema: exitReadingSchema,
          effort: 'low',
        },
      })
      return { reading, failed: false }
    } catch {
      return { reading: { exitType: null, reason: null, lastDay: null, notice: null }, failed: true }
    }
  }

  private async draftExit(ctx: ActionContext): Promise<ActionResult> {
    const { core } = this.deps
    const person = await this.requirePerson(ctx.request)
    const { reading, failed } = await this.readExit(ctx, person)
    const exitType: ExitType =
      reading.exitType ??
      (ctx.request.requestedBy === person.id ? 'Pedido de demissão' : 'Demissão pela empresa')
    const notice = defaultNotice(
      exitType,
      reading.notice,
      noticeDays(exitType, person.startDate, ctx.today),
      this.maxWorkedNotice,
    )
    const immediate = endsAtApproval(exitType)
    const lastDay = immediate
      ? ctx.today
      : reading.lastDay && reading.lastDay >= ctx.today
        ? reading.lastDay
        : proposedLastDay(notice, ctx.today)
    const reason = reading.reason?.trim() || null
    await core.writeField(person.id, 'exit_type', exitType)
    await core.writeField(person.id, 'exit_reason', reason)
    const output: ExitOutput = {
      lastDay,
      notice,
      fields: reason ? ['exit_type', 'exit_reason'] : ['exit_type'],
      approvedBy: null,
      immediate,
    }
    const warnings = [
      failed ? 'A IA não conseguiu ler o pedido: confira tipo, motivo e data antes de aprovar.' : null,
      !failed && !reading.exitType ? 'O pedido não diz o tipo de saída: confira antes de aprovar.' : null,
      !failed && !reading.lastDay ? 'O último dia foi calculado pelo aviso: confira.' : null,
    ].filter(Boolean)
    return { status: 'done', note: [exitNote(output), ...warnings].join(' '), output }
  }

  private async approveExit(ctx: ActionContext & { approverId: string }): Promise<Partial<ActionResult>> {
    const parsed = exitOutputSchema.safeParse(ctx.step.output)
    if (!parsed.success) throw new FlowError('invalid_state', 'the exit proposal is missing')
    const output: ExitOutput = { ...parsed.data, approvedBy: ctx.approverId }
    return { output, anchorDate: output.lastDay, note: exitNote(output) }
  }

  private async prepareConversation(ctx: ActionContext): Promise<ActionResult> {
    const exit = await this.approvedExit(ctx.request.id)
    const person = await this.requirePerson(ctx.request)
    let points: string[]
    try {
      const answer = await runAgentStep(this.deps.gateway, this.deps.actions, {
        agent: AGENT,
        action: 'prepare_conversation',
        subjectRef: requestRef(ctx.request.id),
        recordedInput: { feedback: ctx.step.feedback !== null, lessons: ctx.lessons.length },
        recordedOutput: (script) => ({ points: script.points.length }),
        call: {
          feature: 'offboarding_conversation',
          system: scriptSystem,
          prompt: scriptPrompt({
            firstName: firstName(person),
            lastDay: exit.lastDay,
            notice: exit.notice,
            documents: ctx.definition.documents,
            feedback: ctx.step.feedback,
            lessons: ctx.lessons,
          }),
          schema: scriptSchema,
          effort: 'low',
        },
      })
      points = answer.points
    } catch {
      points = fallbackScript(firstName(person), exit.lastDay, exit.notice)
    }
    return {
      status: 'done',
      note: 'Roteiro da conversa pronto. A liderança marca como feito depois de conversar.',
      output: { lastDay: exit.lastDay, points },
    }
  }

  private async freeSlot(hostId: string, date: string, time: string, minutes: number) {
    const length = minutes * 60 * 1000
    const wanted = zonedTime(date, time, this.timeZone).getTime()
    const dayEnd = zonedTime(date, END_OF_DAY, this.timeZone).getTime()
    const busy = await this.deps.calendar.busy(
      [hostId],
      zonedTime(date, '00:00', this.timeZone).toISOString(),
      zonedTime(date, '23:59', this.timeZone).toISOString(),
    )
    for (let start = wanted; start + length <= Math.max(dayEnd, wanted + length); start += 30 * 60 * 1000) {
      const end = start + length
      if (!busy.some((interval) => Date.parse(interval.start) < end && Date.parse(interval.end) > start)) {
        return { start: new Date(start), end: new Date(end) }
      }
    }
    return { start: new Date(wanted), end: new Date(wanted + length) }
  }

  private async scheduleExitInterview(ctx: ActionContext): Promise<ActionResult> {
    const steps = await this.deps.engine.stepsOf(ctx.request.id)
    const conversation = byAction(steps, 'prepare_conversation')
    if (conversation && !finishedStep(conversation.status)) {
      return {
        status: 'waiting',
        note: 'Espera a conversa de desligamento para não avisar a pessoa antes da liderança.',
        wakeAt: new Date(ctx.now.getTime() + HOUR),
      }
    }
    const exit = await this.approvedExit(ctx.request.id)
    const person = await this.requirePerson(ctx.request)
    const gente = exit.approvedBy ?? ctx.request.requestedBy
    const booked: BookedMeeting[] = bookedSchema.safeParse(ctx.step.output).data?.meetings ?? []
    const missing: string[] = []
    try {
      for (const meeting of ctx.step.definition.meetings) {
        if (booked.some((done) => done.key === meeting.key)) continue
        const hostId = await this.meetingHost(meeting.with, person, gente)
        if (!hostId) {
          missing.push(meeting.title)
          continue
        }
        const date = [addDays(exit.lastDay, meeting.day), addDays(ctx.today, 1)].sort()[1] as string
        const slot = await this.freeSlot(hostId, date, meeting.time, meeting.minutes)
        const { eventId: calendarId } = await this.deps.calendar.createEvent({
          title: `${meeting.title} · ${person.preferredName ?? person.name}`,
          description: `${meeting.title}.`,
          startsAt: slot.start.toISOString(),
          endsAt: slot.end.toISOString(),
          organizerPersonId: hostId,
          attendeePersonIds: [hostId, person.id],
          guestEmails: [],
        })
        booked.push({
          key: meeting.key,
          title: meeting.title,
          startsAt: slot.start.toISOString(),
          endsAt: slot.end.toISOString(),
          hostId,
          eventId: calendarId,
        })
      }
    } catch (error) {
      if (ctx.step.attempts >= 6) throw error
      return {
        status: 'waiting',
        note: 'A agenda não respondeu; tento de novo em uma hora.',
        output: { meetings: booked },
        wakeAt: new Date(ctx.now.getTime() + HOUR),
      }
    }
    if (booked.length === 0 && missing.length > 0) {
      return { status: 'waiting', note: `Ninguém para receber: ${missing.join(', ')}. Marque à mão.` }
    }
    const lines = booked.map((meeting) => `${meeting.title} em ${shortDate(meeting.startsAt.slice(0, 10))}`)
    return {
      status: 'done',
      note: lines.length
        ? `Marcado: ${lines.join('; ')}.${missing.length ? ` Sem quem receba: ${missing.join(', ')}.` : ''}`
        : 'Nada para marcar.',
      output: { meetings: booked },
    }
  }

  private async meetingHost(kind: string, person: Person, gente: string | null): Promise<string | null> {
    if (kind === 'payroll') return (await this.deps.roles?.holders('payroll'))?.[0] ?? null
    if (kind === 'leader') return person.leaderId
    if (kind === 'ceo') return (await this.deps.core.chainAbove(person.id)).at(-1)?.id ?? null
    return gente
  }

  private async endContract(ctx: ActionContext): Promise<ActionResult> {
    const { core, access } = this.deps
    const exit = await this.approvedExit(ctx.request.id)
    const person = await this.requirePerson(ctx.request)
    const endAt = zonedTime(exit.lastDay, END_OF_DAY, this.timeZone)
    if (person.status !== 'offboarded') {
      if (!exit.immediate && ctx.now.getTime() < endAt.getTime()) {
        return {
          status: 'waiting',
          note: `Encerra o vínculo às ${END_OF_DAY} de ${shortDate(exit.lastDay)}.`,
          wakeAt: endAt,
        }
      }
      await core.upsertPerson({ ...person, status: 'offboarded', endDate: exit.lastDay })
      await core.appendEvent({
        id: eventId(`offboarded:${ctx.request.id}`),
        personId: person.id,
        type: 'offboarded',
        occurredAt: (exit.immediate ? ctx.now : endAt).toISOString(),
        source: 'offboarding',
        tier: 'general',
        summary: 'Desligamento',
        ref: requestRef(ctx.request.id),
      })
    }
    const offboardedOn = person.status === 'offboarded' ? (person.endDate ?? exit.lastDay) : exit.lastDay
    const bot = await this.techBotStatus(ctx, person)
    const botOutput = {
      techBotThread: bot?.thread ?? null,
      techBotAskedAt: bot?.askedAt ?? null,
      techBot: bot?.systems ?? [],
    }
    const botNote = bot ? ` ${bot.note}` : ''
    const botWaits = bot?.blocking ?? false
    const waiting = (note: string, pending: string[]): ActionResult => ({
      status: 'waiting',
      note: `${note}${botNote}`,
      output: endOutputSchema.parse({ offboardedOn, pending, ...botOutput }),
      wakeAt: new Date(ctx.now.getTime() + HOUR),
    })
    if (!access) {
      if (botWaits) return waiting('Vínculo encerrado.', [])
      return {
        status: 'done',
        note: `Vínculo encerrado. Confira em Acessos se cada acesso foi revogado.${botNote}`,
        output: endOutputSchema.parse({ offboardedOn, pending: [], ...botOutput }),
      }
    }
    const state = await access.personAccess(person.id)
    const revokes = (await access.openTasksFor(person.id)).filter((task) => task.action === 'revoke')
    const pending = state.granted.map((item) => item.name)
    if (pending.length === 0 && revokes.length === 0) {
      if (botWaits) return waiting('Vínculo encerrado e os acessos da Colmeia revogados.', [])
      return {
        status: 'done',
        note: `Vínculo encerrado e todos os acessos revogados.${botNote}`,
        output: endOutputSchema.parse({ offboardedOn, pending: [], ...botOutput }),
      }
    }
    const lines = state.granted.map((item) => {
      const task = revokes.find((entry) => entry.systemId === item.systemId)
      if (task?.state === 'error') return `${item.name} (${task.error ?? 'falhou'})`
      if (task?.state === 'running') return `${item.name} (revogando agora)`
      return item.name
    })
    return waiting(
      lines.length
        ? `Vínculo encerrado. Falta revogar: ${lines.join(', ')}.`
        : 'Vínculo encerrado. Falta fechar a revogação em Acessos.',
      pending,
    )
  }

  private async techBotStatus(ctx: ActionContext, person: Person): Promise<TechBotStatus | null> {
    const techBot = this.deps.techBot
    if (!techBot) return null
    const before = endOutputSchema.safeParse(ctx.step.output)
    let thread = before.success ? before.data.techBotThread : null
    let askedAt = before.success ? before.data.techBotAskedAt : null
    const kept = before.success ? before.data.techBot : []
    const stale = askedAt !== null && ctx.now.getTime() - Date.parse(askedAt) >= BOT_ASK_AGAIN_MS
    if (thread && stale && kept.some((item) => BOT_PENDING.has(item.state))) thread = null
    const email = person.workEmail?.trim()
    if (!email) {
      return {
        thread,
        askedAt,
        systems: kept,
        note: 'Sem e-mail de trabalho, o bot de saída da engenharia não confere os sistemas dela.',
        blocking: false,
      }
    }
    if (!thread) {
      try {
        thread = await techBot.bot.ask({ email, githubLogin: await techBot.githubLogin(person) })
        askedAt = ctx.now.toISOString()
      } catch {
        return {
          thread: null,
          askedAt,
          systems: kept,
          note: 'Não consegui chamar o bot de saída da engenharia e tento de novo em uma hora.',
          blocking: true,
        }
      }
    }
    let systems: TechBotSystem[]
    try {
      const result = await techBot.bot.result(thread, email)
      if (!result.audited) {
        return {
          thread,
          askedAt,
          systems: kept,
          note: 'O bot de saída da engenharia está conferindo os sistemas.',
          blocking: true,
        }
      }
      systems = result.systems
    } catch {
      return {
        thread,
        askedAt,
        systems: kept,
        note: 'Não consegui ler o bot de saída da engenharia e tento de novo em uma hora.',
        blocking: true,
      }
    }
    const open = systems.filter((item) => BOT_PENDING.has(item.state)).map((item) => item.system)
    const unchecked = systems.filter((item) => item.state === 'not_checked').map((item) => item.system)
    const parts = [
      open.length
        ? `No bot de saída da engenharia, falta revogar: ${open.join(', ')}. A aprovação é no #offboarding-tech.`
        : 'O bot de saída da engenharia não acha mais acesso ativo.',
    ]
    if (unchecked.length) parts.push(`O bot não conseguiu conferir: ${unchecked.join(', ')}.`)
    return { thread, askedAt, systems, note: parts.join(' '), blocking: open.length > 0 }
  }

  private async prepareSeverance(ctx: ActionContext): Promise<ActionResult> {
    const exit = await this.approvedExit(ctx.request.id)
    const deadline = payBy(exit.lastDay)
    const asked = ctx.step.feedback?.trim() || null
    const before = severanceOutputSchema.safeParse(ctx.step.output)
    const previous = before.success ? before.data.adjust : null
    if (asked && !(previous?.corrected && previous.text === asked)) {
      return {
        status: 'waiting',
        note: `O DP pediu ajuste: ${asked} Gente corrige o tipo de saída ou o aviso, e a lista volta para o DP.`,
        output: { lastDay: exit.lastDay, payBy: deadline, adjust: { text: asked, corrected: false } },
        wakeAt: null,
      }
    }
    return {
      status: 'done',
      note: asked
        ? `Gente corrigiu depois do pedido do DP. Pagar a rescisão até ${shortDate(deadline)}.`
        : `Pagar a rescisão até ${shortDate(deadline)}. O DP confere na Colmeia o que entra para este tipo de saída.`,
      output: { lastDay: exit.lastDay, payBy: deadline, adjust: null },
    }
  }

  private async adjustAsked(requestId: string): Promise<FlowStep | undefined> {
    const step = byAction(await this.deps.engine.stepsOf(requestId), 'prepare_severance')
    if (step?.status !== 'waiting') return undefined
    const parsed = severanceOutputSchema.safeParse(step.output)
    return parsed.success && parsed.data.adjust && !parsed.data.adjust.corrected ? step : undefined
  }

  async cancelled(request: FlowRequest): Promise<void> {
    if (!request.personId) return
    const person = await this.deps.core.getPerson(request.personId)
    if (!person || person.status === 'offboarded') return
    await this.deps.core.writeField(person.id, 'exit_type', null)
    await this.deps.core.writeField(person.id, 'exit_reason', null)
  }

  private async managedRequest(viewer: Viewer, requestId: string, roles: readonly string[]) {
    if (!roles.some((role) => viewer.roles.includes(role as Viewer['roles'][number]))) {
      throw new OffboardingError('forbidden', 'only the people team and payroll read an offboarding')
    }
    const request = await this.deps.engine.requestOf(requestId)
    if (request?.kind !== 'offboarding' || !request.personId) {
      throw new OffboardingError('not_found', 'offboarding not found')
    }
    const person = await this.deps.core.getPerson(request.personId)
    if (!person) throw new OffboardingError('not_found', 'offboarding not found')
    return { request, person }
  }

  private async readExitField(viewer: Viewer, personId: string, field: 'exit_type' | 'exit_reason') {
    try {
      return await this.deps.core.readField(viewer, personId, field, PURPOSE)
    } catch (error) {
      if (error instanceof FieldReadDenied)
        throw new OffboardingError('forbidden', 'the viewer cannot read this')
      throw error
    }
  }

  async details(viewer: Viewer, requestId: string): Promise<OffboardingDetails> {
    const { request, person } = await this.managedRequest(viewer, requestId, ['people_team', 'payroll'])
    const exit = await this.exitOf(requestId)
    const exitType = await this.readExitField(viewer, person.id, 'exit_type')
    const reason = await this.readExitField(viewer, person.id, 'exit_reason')
    const known = exitTypeSchema.safeParse(exitType)
    return {
      requestId: request.id,
      person: { id: person.id, name: person.name },
      exitType,
      reason,
      lastDay: exit?.output.lastDay ?? null,
      notice: exit?.output.notice ?? null,
      approved: exit?.step.status === 'done',
      payBy: exit ? payBy(exit.output.lastDay) : null,
      severance: known.success && exit ? severanceItems(known.data, exit.output.notice) : [],
      maxWorkedNotice: this.maxWorkedNotice,
      adjust:
        severanceOutputSchema.safeParse((await this.adjustAsked(requestId))?.output).data?.adjust?.text ??
        null,
    }
  }

  async correct(viewer: Viewer, requestId: string, patch: ExitPatch): Promise<OffboardingDetails> {
    const { person } = await this.managedRequest(viewer, requestId, ['people_team'])
    const exit = await this.exitOf(requestId)
    const adjusting = exit?.step.status === 'done' ? await this.adjustAsked(requestId) : undefined
    if (!exit || (exit.step.status !== 'awaiting_approval' && !adjusting)) {
      throw new OffboardingError(
        'invalid_state',
        'the exit changes only while it waits for approval or the payroll asked for an adjustment',
      )
    }
    if (patch.exitType) await this.deps.core.writeField(person.id, 'exit_type', patch.exitType)
    if (patch.reason !== undefined) await this.deps.core.writeField(person.id, 'exit_reason', patch.reason)
    const reasonKept =
      patch.reason !== undefined ? patch.reason !== null : exit.output.fields.includes('exit_reason')
    const output: ExitOutput = {
      ...exit.output,
      ...(patch.exitType ? { immediate: endsAtApproval(patch.exitType) } : {}),
      ...(patch.lastDay ? { lastDay: patch.lastDay } : {}),
      ...(patch.notice ? { notice: splitNotice(patch.notice, this.maxWorkedNotice) } : {}),
      fields: reasonKept ? ['exit_type', 'exit_reason'] : ['exit_type'],
    }
    await this.deps.engine.patchStep(requestId, exit.step.key, () => ({
      output,
      note: `${exitNote(output)} Corrigido por Gente.`,
    }))
    if (adjusting) {
      await this.deps.engine.patchStep(requestId, adjusting.key, (step) => {
        const parsed = severanceOutputSchema.parse(step.output)
        return {
          output: { ...parsed, adjust: parsed.adjust ? { ...parsed.adjust, corrected: true } : null },
        }
      })
      await this.deps.engine.wake(requestId, adjusting.key)
    }
    return this.details(viewer, requestId)
  }
}
