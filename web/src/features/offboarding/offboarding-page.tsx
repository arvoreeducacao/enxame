import { CaretRight, Check, ExclamationMark, HourglassMedium, Minus } from '@phosphor-icons/react'
import { Link, useParams } from 'react-router'
import { z } from 'zod'
import { interpolate } from '../../i18n/format.js'
import { useSession } from '../../session/session-context.js'
import { AiMark } from '../../ui/ai.js'
import { ResourceView } from '../../ui/resource-view.js'
import { canRunAdmissions } from '../admission/access.js'
import { loadAdmission, type RequestView, type StepView } from '../admission/api.js'
import { HandoffText } from '../admission/handoff-text.js'
import { messages as admissionMessages } from '../admission/messages.js'
import { leadsDecision, StepActions } from '../admission/step-actions.js'
import {
  byAction,
  handoffDraft,
  localDate,
  nameInTitle,
  phases,
  type StepTone,
  stepNote,
  stepWhen,
  toneOf,
} from '../admission/view.js'
import { useReloadable } from '../time/use-reloadable.js'
import { loadDetails, type OffboardingDetails } from './api.js'
import { messages } from './messages.js'
import { type SeveranceActions, SeverancePanel, severanceActions } from './severance-panel.js'
import { leavingTitle } from './view.js'

const text = messages.page

export type OffboardingData = { view: RequestView; details: OffboardingDetails | null }

export async function loadOffboardingData(requestId: string, signal: AbortSignal): Promise<OffboardingData> {
  const [view, details] = await Promise.all([
    loadAdmission(requestId, signal),
    loadDetails(requestId, signal),
  ])
  return { view, details }
}

function Crumb({ name }: { name?: string }) {
  return (
    <header className="e-top">
      <nav aria-label={messages.list.title} className="adm-crumb">
        <Link className="adm-crumb-link" to="/offboardings">
          {text.crumb}
        </Link>
        {name ? (
          <>
            <CaretRight aria-hidden="true" />
            <span aria-current="page">{name}</span>
          </>
        ) : null}
      </nav>
    </header>
  )
}

const toneIcons = {
  done: Check,
  skipped: Minus,
  attention: ExclamationMark,
  agent: HourglassMedium,
  next: HourglassMedium,
} as const

const techBotOutput = z.object({
  techBot: z
    .array(
      z.object({
        system: z.string(),
        state: z.enum(['has_access', 'likely', 'not_checked', 'clean', 'revoked', 'failed']),
      }),
    )
    .default([]),
})

export function TechBotFacts({ step }: { step: StepView }) {
  if (step.definition.action !== 'end_contract') return null
  const parsed = techBotOutput.safeParse(step.output)
  if (!parsed.success || parsed.data.techBot.length === 0) return null
  return (
    <dl className="of-facts of-bot" aria-label={text.techBot.label}>
      {parsed.data.techBot.map((item) => (
        <div key={item.system}>
          <dt>{item.system}</dt>
          <dd>{text.techBot.states[item.state]}</dd>
        </div>
      ))}
    </dl>
  )
}

const severanceShown = (step: StepView, details: OffboardingDetails | null): details is OffboardingDetails =>
  details !== null &&
  details.severance.length > 0 &&
  (step.status === 'awaiting_approval' ||
    step.status === 'done' ||
    (step.status === 'waiting' && details.adjust !== null))

function StepRow({
  requestId,
  step,
  details,
  today,
  peopleTeam,
  actions,
  lead,
  onChanged,
}: {
  requestId: string
  step: StepView
  details: OffboardingDetails | null
  today: string
  peopleTeam: boolean
  actions: SeveranceActions
  lead: boolean
  onChanged: () => void
}) {
  const tone: StepTone = toneOf(step)
  const handoff = handoffDraft(step)
  const Icon = toneIcons[tone]
  const severance = step.definition.action === 'prepare_severance' && severanceShown(step, details)
  const note = severance ? null : (stepNote(step, text.outsidePlan) ?? step.definition.detail)
  const look = tone === 'agent' ? 'working' : tone
  return (
    <li className={`adm-step adm-${look}`}>
      <span className="adm-step-date">{stepWhen(step)}</span>
      <span className="adm-step-icon">
        {tone === 'agent' ? (
          <AiMark state={step.status === 'running' ? 'working' : 'idle'} />
        ) : (
          <Icon aria-hidden="true" weight="bold" />
        )}
      </span>
      <div className="adm-step-body">
        <b>{step.definition.name}</b>
        <span className="e-visually-hidden">: {admissionMessages.step.states[tone]}.</span>
        {note ? <small>{note}</small> : null}
        <TechBotFacts step={step} />
        {handoff ? <HandoffText draft={handoff} /> : null}
        {step.approval && tone !== 'done' && tone !== 'skipped' ? (
          <span className="adm-step-meta">
            <span className="of-step-role">{messages.approvalBy[step.approval]}</span>
          </span>
        ) : null}
        {severance && details ? (
          <SeverancePanel
            step={step}
            details={details}
            today={today}
            peopleTeam={peopleTeam}
            actions={actions}
            onChanged={onChanged}
          />
        ) : (
          <StepActions requestId={requestId} step={step} onChanged={onChanged} lead={lead} />
        )}
      </div>
    </li>
  )
}

export function OffboardingView({
  data,
  today,
  peopleTeam,
  onChanged,
  actionsFor = severanceActions,
}: {
  data: OffboardingData
  today: string
  peopleTeam: boolean
  onChanged: () => void
  actionsFor?: (requestId: string, stepKey: string) => SeveranceActions
}) {
  const { view, details } = data
  const { request } = view
  const name = details?.person.name ?? nameInTitle(request.title)
  const lastDay = details?.lastDay ?? request.anchorDate
  const open = request.status === 'running' || request.status === 'planning'
  const severance = byAction(view.steps, 'prepare_severance')
  const actions = actionsFor(request.id, severance?.key ?? 'severance')
  const severanceDecides = severance?.canDecide === true && severanceShown(severance, details)
  const leadKey = severanceDecides
    ? null
    : (phases(view.steps)
        .flatMap((group) => group.steps)
        .find(leadsDecision)?.key ?? null)
  return (
    <>
      <Crumb name={name} />
      <div className="adm">
        <section className="adm-main">
          <div className="adm-who">
            <div className="adm-who-text">
              <p className="e-model-eyebrow">{text.eyebrow}</p>
              <h1 className="e-model-title">{leavingTitle(name, lastDay, today)}</h1>
              <p className="adm-who-meta">
                <span className="adm-agent">
                  <AiMark />
                  {text.agent}
                </span>
                {view.template ? (
                  <span>{interpolate(text.template, { name: view.template.name })}</span>
                ) : null}
              </p>
            </div>
          </div>
          {open ? null : (
            <p className="adm-closed" role="status">
              {interpolate(text.closed, { status: admissionMessages.requestStatus[request.status] })}
            </p>
          )}
          {peopleTeam ? null : <p className="adm-follows">{text.reasonWithPeople}</p>}
          {phases(view.steps).map((group) => (
            <section key={group.phase} className="adm-group" aria-labelledby={`of-phase-${group.phase}`}>
              <h2 id={`of-phase-${group.phase}`} className="adm-phase">
                {messages.phases[group.phase]}
              </h2>
              <ul className="adm-steps">
                {group.steps.map((step) => (
                  <StepRow
                    key={step.key}
                    requestId={request.id}
                    step={step}
                    details={details}
                    today={today}
                    peopleTeam={peopleTeam}
                    actions={actions}
                    lead={step.key === leadKey}
                    onChanged={onChanged}
                  />
                ))}
              </ul>
            </section>
          ))}
        </section>
      </div>
    </>
  )
}

export function OffboardingPage() {
  const { requestId = '' } = useParams()
  const session = useSession()
  const { resource, reload } = useReloadable(() => (signal) => loadOffboardingData(requestId, signal))
  if (resource.status === 'ready') {
    return (
      <OffboardingView
        data={resource.data}
        today={localDate(new Date())}
        peopleTeam={canRunAdmissions(session)}
        onChanged={reload}
      />
    )
  }
  return (
    <>
      <Crumb />
      <div className="e-body">
        <ResourceView resource={resource} loading={text.loading} shape="person" error={text.failure}>
          {() => null}
        </ResourceView>
      </div>
    </>
  )
}
