import type { AgentActionLog } from '../agents/actions.js'
import type { ModelGateway } from '../agents/gateway.js'
import type { CoreStore } from '../core/store.js'
import type { FlowEngine } from '../flows/engine.js'
import type { Calendar } from '../recruiting/ports.js'
import { createOffboardingApi } from './api.js'
import { type AccessState, OffboardingService, type RoleHolders, type TechBotAccess } from './service.js'

export type OffboardingModuleDeps = {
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

export function createOffboardingModule(deps: OffboardingModuleDeps) {
  const service = new OffboardingService(deps)
  deps.engine.registerAgent(service.agent())
  return { service, routes: createOffboardingApi(service) }
}

export type OffboardingModule = ReturnType<typeof createOffboardingModule>
