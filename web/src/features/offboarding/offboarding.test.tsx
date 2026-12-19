import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { OUTSIDE_IMPORT } from '../../../../src/flows/model.js'
import type { RequestView, StepView } from '../admission/api.js'
import type { OffboardingDetails } from './api.js'
import { feature } from './feature.js'
import { type OffboardingData, OffboardingView } from './offboarding-page.js'
import { type SeveranceActions, SeverancePanel } from './severance-panel.js'
import { daysUntil, firstName, leavingTitle, noticeLabel, noticeTotal, payByWhen, splitHint } from './view.js'

const today = '2027-01-12'

function severanceStep(status: StepView['status'], note: string | null = null): StepView {
  return {
    key: 'severance',
    position: 9,
    definition: {
      key: 'severance',
      name: 'Rescisão para o DP validar',
      detail: 'Pagamento em até 10 dias depois do último dia',
      day: 10,
      until: false,
      owner: 'agent',
      action: 'prepare_severance',
      prepares: null,
      approval: 'payroll',
      collects: [],
      meetings: [],
    },
    owner: 'agent',
    approval: 'payroll',
    status,
    dueDate: '2027-01-26',
    note,
    output: null,
    canAct: false,
    canDecide: status === 'awaiting_approval',
  }
}

function details(patch: Partial<OffboardingDetails> = {}): OffboardingDetails {
  return {
    requestId: 'r1',
    person: { id: 'p1', name: 'Lucas Andrade' },
    exitType: 'Sem justa causa',
    lastDay: '2027-01-16',
    notice: { kind: 'worked', days: 30 },
    approved: true,
    payBy: '2027-01-26',
    severance: ['Saldo de salário', 'Férias vencidas e proporcionais com 1/3'],
    adjust: null,
    maxWorkedNotice: 30,
    ...patch,
  }
}

const actions = (): SeveranceActions => ({
  validate: vi.fn(async () => null),
  askAdjust: vi.fn(async () => null),
  correct: vi.fn(async () => null),
})

function panel(
  step: StepView,
  d: OffboardingDetails,
  extra: Partial<Parameters<typeof SeverancePanel>[0]> = {},
) {
  return renderToStaticMarkup(
    <SeverancePanel
      step={step}
      details={d}
      today={today}
      peopleTeam={false}
      actions={actions()}
      onChanged={() => undefined}
      {...extra}
    />,
  )
}

describe('offboarding view helpers', () => {
  it('counts days and titles who leaves', () => {
    expect(daysUntil(today, '2027-01-19')).toBe(7)
    expect(leavingTitle('Lucas', today, today)).toBe('Lucas sai hoje')
    expect(leavingTitle('Lucas', '2027-01-16', today)).toMatch(/^Lucas sai em /)
    expect(leavingTitle('Lucas', '2027-01-02', today)).toMatch(/^Lucas saiu em /)
    expect(leavingTitle('Lucas', null, today)).toBe('Lucas ainda sem último dia')
    expect(payByWhen('2027-01-19', today)).toEqual({ when: 'em 7 dias', late: false })
    expect(payByWhen('2027-01-13', today)).toEqual({ when: 'amanhã', late: false })
    expect(payByWhen('2027-01-02', today)).toEqual({ when: 'já passou', late: true })
    expect(firstName('  Lucas Andrade ')).toBe('Lucas')
    expect(noticeLabel({ kind: 'worked', days: 30, paidDays: 12 })).toBe(
      '30 dias trabalhados e 12 indenizados',
    )
    expect(noticeLabel({ kind: 'worked', days: 30 })).toBe('Trabalhado, 30 dias')
    expect(noticeTotal({ kind: 'worked', days: 30, paidDays: 12 })).toBe(42)
    expect(splitHint(42, 30)).toBe('30 trabalhados e 12 indenizados')
    expect(splitHint(20, 30)).toBe('20 trabalhados')
  })
})

describe('severance panel', () => {
  it('shows the AI draft with its basis while it waits for the payroll', () => {
    const html = panel(severanceStep('awaiting_approval'), details())
    expect(html).toContain('is-draft')
    expect(html).toContain('Escrita pela IA')
    expect(html).toContain('Com base em: CLT')
    expect(html).toContain('Saldo de salário')
    expect(html).toContain('Validar a rescisão')
    expect(html).toContain('Pedir ajuste')
  })

  it('asks for confirmation in place, without a dialog', () => {
    const html = panel(severanceStep('awaiting_approval'), details(), { initialMode: 'confirming' })
    expect(html).toContain('Validar a rescisão de Lucas, com pagamento até')
    expect(html).toContain('Confirmar')
    expect(html).not.toContain('role="dialog"')
  })

  it('keeps the send button enabled in the adjust form', () => {
    const html = panel(severanceStep('awaiting_approval'), details(), { initialMode: 'adjusting' })
    expect(html).toContain('Mandar para Gente')
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>Mandar para Gente/)
  })

  it('drops the draft wash once validated', () => {
    const html = panel(severanceStep('done'), details())
    expect(html).not.toContain('is-draft')
    expect(html).not.toContain('Validar a rescisão')
  })

  it('shows the asked adjustment and lets the people team fix the exit', () => {
    const asked = details({ adjust: 'O aviso foi indenizado.' })
    const payroll = panel(severanceStep('waiting'), asked)
    expect(payroll).toContain('O aviso foi indenizado.')
    expect(payroll).not.toContain('Salvar e refazer a lista')
    const people = panel(severanceStep('waiting'), asked, { peopleTeam: true })
    expect(people).toContain('Salvar e refazer a lista')
    const split = panel(
      severanceStep('waiting'),
      details({ adjust: 'Confira o aviso.', notice: { kind: 'worked', days: 30, paidDays: 12 } }),
      { peopleTeam: true },
    )
    expect(split).toContain('value="42"')
    expect(split).toContain('30 trabalhados e 12 indenizados')
  })
})

function data(step: StepView, d: OffboardingDetails | null = details()): OffboardingData {
  const view: RequestView = {
    request: {
      id: 'r1',
      kind: 'offboarding',
      title: 'Desligamento · Lucas Andrade',
      personId: 'p1',
      status: 'running',
      anchorDate: '2027-01-16',
      error: null,
      createdAt: '2027-01-02T12:00:00Z',
      closedAt: null,
      waitingOn: [],
      waitingSteps: [],
    },
    template: { id: 't1', name: 'Desligamento', version: 1 },
    steps: [step],
  }
  return { view, details: d }
}

function page(d: OffboardingData, peopleTeam = false) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <OffboardingView
        data={d}
        today={today}
        peopleTeam={peopleTeam}
        onChanged={() => undefined}
        actionsFor={() => actions()}
      />
    </MemoryRouter>,
  )
}

describe('offboarding page', () => {
  it('shows the payroll the severance and hides the reason', () => {
    const html = page(data(severanceStep('awaiting_approval')))
    expect(html).toContain('Lucas Andrade sai em')
    expect(html).toContain('O motivo da saída fica com Gente.')
    expect(html).toContain('DP valida')
    expect(html).toContain('Validar a rescisão')
    expect(html).toContain('href="/offboardings"')
  })

  it('does not tell the people team the reason stays with them', () => {
    const html = page(data(severanceStep('awaiting_approval')), true)
    expect(html).not.toContain('O motivo da saída fica com Gente.')
  })

  it('falls back to the step note when there are no details', () => {
    const html = page(data(severanceStep('pending', 'Espera o último dia.'), null))
    expect(html).toContain('Espera o último dia.')
    expect(html).not.toContain('Escrita pela IA')
  })

  it('says a skipped step is outside the plan of this offboarding, not of an admission', () => {
    const skipped = severanceStep('skipped', OUTSIDE_IMPORT)
    const html = page(data({ ...skipped, definition: { ...skipped.definition, action: 'send_email' } }, null))
    expect(html).toContain('Fora do plano deste desligamento.')
    expect(html).not.toContain('admissão')
  })

  it('lists the tech bot result per system under the end of the contract', () => {
    const waiting = severanceStep('waiting', 'Vínculo encerrado.')
    const end = {
      ...waiting,
      definition: { ...waiting.definition, action: 'end_contract' },
      output: {
        offboardedOn: '2027-01-29',
        pending: [],
        techBot: [
          { system: 'GitHub', state: 'revoked' },
          { system: 'Pritunl', state: 'not_checked' },
        ],
      },
    }
    const html = page(data(end, null))
    expect(html).toContain('Sistemas da engenharia, pelo bot de saída')
    expect(html).toContain('<dt>GitHub</dt><dd>revogado</dd>')
    expect(html).toContain('<dt>Pritunl</dt><dd>não conferido</dd>')
    const other = page(data({ ...end, definition: { ...end.definition, action: 'send_email' } }, null))
    expect(other).not.toContain('pelo bot de saída')
  })

  it('registers both routes and the nav slot', () => {
    expect(feature.routes.map((route) => route.path)).toEqual(['offboardings', 'offboardings/:requestId'])
    expect(feature.nav?.[0]?.slot).toBe('offboardings')
  })
})
