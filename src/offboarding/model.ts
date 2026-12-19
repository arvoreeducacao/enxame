import { z } from 'zod'
import { addDays } from '../flows/model.js'

const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const OFFBOARDING_PREFIX = 'offboarding:'

export const exitTypes = [
  'Demissão pela empresa',
  'Pedido de demissão',
  'Fim de contrato',
  'Acordo entre as partes',
  'Demissão por justa causa',
] as const
export const exitTypeSchema = z.enum(exitTypes)
export type ExitType = z.infer<typeof exitTypeSchema>

export const noticeKinds = ['worked', 'paid', 'none'] as const
export const noticeKindSchema = z.enum(noticeKinds)
export type NoticeKind = z.infer<typeof noticeKindSchema>

export const noticeSchema = z.object({
  kind: noticeKindSchema,
  days: z.number().int().min(0).max(90),
  paidDays: z.number().int().min(0).max(90).default(0),
})
export type Notice = z.input<typeof noticeSchema>
export type SplitNotice = z.output<typeof noticeSchema>

export const exitOutputSchema = z.object({
  lastDay: calendarDate,
  notice: noticeSchema,
  fields: z.array(z.enum(['exit_type', 'exit_reason'])),
  approvedBy: z.uuid().nullable(),
  immediate: z.boolean().default(false),
})
export type ExitOutput = z.infer<typeof exitOutputSchema>

export const conversationOutputSchema = z.object({
  lastDay: calendarDate,
  points: z.array(z.string()),
})

export const severanceAdjustSchema = z.object({ text: z.string(), corrected: z.boolean() })
export type SeveranceAdjust = z.infer<typeof severanceAdjustSchema>

export const severanceOutputSchema = z.object({
  lastDay: calendarDate,
  payBy: calendarDate,
  adjust: severanceAdjustSchema.nullable().default(null),
})

export const techBotSystemSchema = z.object({
  system: z.string(),
  state: z.enum(['has_access', 'likely', 'not_checked', 'clean', 'revoked', 'failed']),
})

export const endOutputSchema = z.object({
  offboardedOn: calendarDate,
  pending: z.array(z.string()),
  techBotThread: z.string().nullable().default(null),
  techBotAskedAt: z.string().nullable().default(null),
  techBot: z.array(techBotSystemSchema).default([]),
})

export const exitPatchSchema = z
  .object({
    exitType: exitTypeSchema,
    reason: z.string().trim().min(1).max(300).nullable(),
    lastDay: calendarDate,
    notice: noticeSchema,
  })
  .partial()
  .strict()
export type ExitPatch = z.infer<typeof exitPatchSchema>

export const PAYMENT_DAYS = 10
export const MAX_WORKED_NOTICE_DAYS = 30

const noticeLabels: Record<NoticeKind, string> = {
  worked: 'trabalhado',
  paid: 'indenizado',
  none: 'sem aviso',
}

export const shortDate = (date: string) => `${Number(date.slice(8, 10))}/${Number(date.slice(5, 7))}`

export function personOf(subjectRef: string): string | null {
  const match = /^offboarding:([0-9a-f-]{36})$/.exec(subjectRef)
  return match ? (match[1] as string) : null
}

export function fullYears(startDate: string | null, today: string): number {
  if (!startDate || startDate > today) return 0
  const [startYear, startMonth, startDay] = startDate.split('-').map(Number) as [number, number, number]
  const [year, month, day] = today.split('-').map(Number) as [number, number, number]
  const years = year - startYear - (month < startMonth || (month === startMonth && day < startDay) ? 1 : 0)
  return Math.max(0, years)
}

export const JUST_CAUSE: ExitType = 'Demissão por justa causa'

export const endsAtApproval = (exitType: ExitType | string | null) => exitType === JUST_CAUSE

export function noticeDays(exitType: ExitType, startDate: string | null, today: string): number {
  if (exitType === 'Fim de contrato' || exitType === JUST_CAUSE) return 0
  if (exitType === 'Pedido de demissão') return 30
  return Math.min(90, 30 + 3 * fullYears(startDate, today))
}

export function splitNotice(notice: Notice, maxWorked: number = MAX_WORKED_NOTICE_DAYS): SplitNotice {
  if (notice.kind === 'none') return { kind: 'none', days: 0, paidDays: 0 }
  if (notice.kind === 'paid') return { kind: 'paid', days: notice.days + (notice.paidDays ?? 0), paidDays: 0 }
  const total = notice.days + (notice.paidDays ?? 0)
  const worked = Math.min(total, maxWorked)
  return { kind: 'worked', days: worked, paidDays: total - worked }
}

export function defaultNotice(
  exitType: ExitType,
  kind: NoticeKind | null,
  days: number,
  maxWorked: number = MAX_WORKED_NOTICE_DAYS,
): SplitNotice {
  if (days === 0) return { kind: 'none', days: 0, paidDays: 0 }
  const chosen = kind ?? (exitType === 'Pedido de demissão' ? 'worked' : 'paid')
  return splitNotice({ kind: chosen, days }, maxWorked)
}

export const indemnifiedDays = (notice: Notice): number =>
  notice.kind === 'paid' ? notice.days : notice.kind === 'worked' ? (notice.paidDays ?? 0) : 0

export function proposedLastDay(notice: Notice, today: string): string {
  return notice.kind === 'worked' ? addDays(today, notice.days) : addDays(today, 7)
}

export const payBy = (lastDay: string) => addDays(lastDay, PAYMENT_DAYS)

export function noticeText(notice: Notice): string {
  if (notice.kind === 'none') return 'sem aviso prévio'
  const paid = notice.kind === 'worked' ? (notice.paidDays ?? 0) : 0
  const base = `aviso ${noticeLabels[notice.kind]} de ${notice.days} dias`
  return paid > 0 ? `${base} e indenizado de ${paid} dias` : base
}

export function exitNote(output: ExitOutput): string {
  return `Último dia ${shortDate(output.lastDay)}, ${noticeText(output.notice)}. Tipo e motivo ficam na ficha da pessoa, para Gente e DP.`
}

export function severanceItems(exitType: ExitType, notice: Notice): string[] {
  const base = ['Saldo de salário', 'Férias vencidas e proporcionais, com um terço', '13º proporcional']
  const paid = indemnifiedDays(notice)
  const paidNotice = paid > 0 ? [`Aviso prévio indenizado de ${paid} dias`] : []
  switch (exitType) {
    case 'Demissão pela empresa':
      return [...base, ...paidNotice, 'Multa de 40% do FGTS', 'Guias de saque do FGTS e do seguro-desemprego']
    case 'Acordo entre as partes':
      return [
        ...base,
        ...(paid > 0 ? [`Metade do aviso prévio indenizado de ${paid} dias`] : []),
        'Multa de 20% do FGTS',
        'Saque de até 80% do FGTS, sem seguro-desemprego',
      ]
    case 'Fim de contrato':
      return [...base, 'Guia de saque do FGTS']
    case 'Demissão por justa causa':
      return [
        'Saldo de salário',
        'Férias vencidas, com um terço',
        'Sem 13º proporcional, aviso prévio, multa ou saque do FGTS',
      ]
    case 'Pedido de demissão':
      return [
        ...base,
        ...(notice.kind === 'paid'
          ? ['Desconto do aviso prévio não cumprido, se a empresa não dispensou']
          : []),
        'Sem multa nem saque do FGTS',
      ]
  }
}

export const MAX_BATCH = 30

export const manyRequestSchema = z.object({
  personIds: z
    .array(z.uuid())
    .min(1)
    .max(MAX_BATCH)
    .refine((ids) => new Set(ids).size === ids.length),
  text: z.string().trim().min(3).max(4000),
})
export type ManyRequest = z.infer<typeof manyRequestSchema>
