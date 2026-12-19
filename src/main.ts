import { ECSClient } from '@aws-sdk/client-ecs'
import { KMSClient } from '@aws-sdk/client-kms'
import { serve } from '@hono/node-server'
import { createAccessModule } from './access/index.js'
import { createAccountsModule, loadAccountsConfig } from './accounts/index.js'
import { createAdmissionModule } from './admission/index.js'
import { createSignatree, loadSignatreeConfig } from './admission/signatree.js'
import { AgentActionLog } from './agents/actions.js'
import { createModelGateway, createUnconfiguredGateway, loadGatewayConfig } from './agents/gateway.js'
import { createAgentWorkApi } from './agents/work.js'
import { googleEnabled } from './auth/google.js'
import { sessionTokenOf } from './auth/middleware.js'
import { SessionStore } from './auth/sessions.js'
import { createPublicCareers } from './careers/index.js'
import { createPagesModule } from './careers/pages/index.js'
import { createPostgresPagesRepository } from './careers/pages/postgres.js'
import { createReviewAlerts } from './careers/reviews/index.js'
import { createS3AudioObjects } from './compliance/audio-objects.js'
import { AI_CASES_DROPPED_BEFORE, ComplianceStore } from './compliance/store.js'
import { createComplianceVault, loadComplianceConfig } from './compliance/vault.js'
import { CONDUCT_JUDGE_CUTOFF } from './conduct/judge.js'
import { ConductFindingStore } from './conduct/store.js'
import { loadConfig } from './config.js'
import { agendaLines } from './conversations/agenda.js'
import { createMeetingCalendar } from './conversations/calendar.js'
import { createConversationsModule, loadConversationsToken, loadKeepAudio } from './conversations/index.js'
import { ConversationStore } from './conversations/store.js'
import { CoreStore } from './core/store.js'
import { BACKGROUND_LOOPS_LOCK, connectLockSession, runAsLeader } from './db/leader.js'
import { migrate } from './db/migrate.js'
import { createPool } from './db/pool.js'
import { createDevelopmentModule } from './development/index.js'
import { createEvidenceModule } from './evidence/index.js'
import { createFeedbackModule } from './feedback/index.js'
import { createMcpRequestBoard, loadRequestBoardConfig } from './flows/board.js'
import { createHandoffActions, handoffSpecs, pendingReadyNote } from './flows/handoff.js'
import { createFlowsModule } from './flows/index.js'
import { FlowSlack } from './flows/slack.js'
import { createGupyModule } from './gupy/index.js'
import { createInsightsModule } from './insights/index.js'
import { createLaunchesModule } from './launches/index.js'
import { loadLearningConfig } from './learning/config.js'
import { createLearningModule } from './learning/index.js'
import { createListeningModule } from './listening/index.js'
import { ListeningStore } from './listening/store.js'
import { createPostgresOAuthStore } from './mcp/index.js'
import { createMemoryModule } from './memory/index.js'
import { createOffboardingModule } from './offboarding/index.js'
import { offboardingSlack } from './offboarding/slack.js'
import { createSlackTechBot, loadTechBotConfig } from './offboarding/tech-bot.js'
import { createOrgModule } from './org/module.js'
import { createPeopleImportRoutes, localDay } from './people-import/routes.js'
import { createPoliciesModule } from './policies/index.js'
import { createPromotionModule } from './promotion/index.js'
import { promotionSlack } from './promotion/slack.js'
import { createPulseModule } from './pulse/index.js'
import { createGoogleCalendar, loadGoogleCalendarConfig } from './recruiting/channels/google.js'
import { createTokenCipher } from './recruiting/channels/token-cipher.js'
import { createWhatsAppMessenger, loadWhatsAppConfig } from './recruiting/channels/whatsapp.js'
import { createEcsSandbox, loadSandboxConfig } from './recruiting/coding/sandbox.js'
import { createRecruitingModule } from './recruiting/index.js'
import { createChannelMessenger, createUnavailableCalendar } from './recruiting/ports.js'
import { createMeetingRecorder, loadRecorderConfig } from './recruiting/recorder/client.js'
import { createS3Client, createS3RecordingObjects } from './recruiting/recorder/objects.js'
import { createElevenLabsTranscriber } from './recruiting/recorder/transcriber.js'
import { createVoiceClient, loadVoiceConfig } from './recruiting/trials/voice.js'
import { createReviewsModule } from './reviews/index.js'
import { createKeyProvider, loadKeyConfig } from './security/keys.js'
import { FieldVault } from './security/vault.js'
import { createApp } from './server/app.js'
import {
  climateNoticeEnabled,
  createSlackConnections,
  createUnavailableSlackConnections,
  loadSlackConnectionsConfig,
  PostgresSlackClimateNotices,
  PostgresSlackConnectionStore,
  sendClimateNotice,
} from './slack/connections/index.js'
import { DirectConduct } from './slack/direct-conduct/index.js'
import { createSlackModule, loadSlackConfig, slackSocketConfig } from './slack/index.js'
import { createOpeningLeaderNotice } from './slack/opening-leader.js'
import { createReferralNotice } from './slack/referral-notice.js'
import { SlackThreads } from './slack/threads.js'
import { createTimeOffDecisionNotice, createTimeOffNotice, type RoleHolders } from './slack/time-off.js'
import { createSlackChannelList, createSlackDirect } from './slack/web-api.js'
import { createPublicThemeRoutes, createThemeApi } from './theme/api.js'
import { setThemeStore } from './theme/index.js'
import { ThemeStore } from './theme/store.js'
import { localDate } from './time/clock.js'
import { createTimeModule, loadTimeConfig } from './time/index.js'
import { createTimeClockSlackHandler } from './time/own-clock/slack.js'

const config = loadConfig()
if (!config.databaseUrl) throw new Error('DATABASE_URL is required')
const pool = createPool(config.databaseUrl)
const themeStore = new ThemeStore(pool)
setThemeStore(themeStore)
await migrate(pool)
const backgroundLoops: Array<() => void> = []
const keyConfig = loadKeyConfig()
if (!keyConfig)
  throw new Error(
    'field encryption is not configured: set KMS_KEY_ARN_* and AWS_REGION, or FIELD_KEY_LOCAL outside production',
  )
const vault = await FieldVault.create(pool, createKeyProvider(keyConfig))
const core = new CoreStore(pool, vault)
const gatewayConfig = loadGatewayConfig()
const whatsapp = loadWhatsAppConfig()
const calendarConfig = loadGoogleCalendarConfig()
const { clientId, clientSecret, allowedDomains } = config.google
const tokenKey = process.env.RECRUITING_TOKEN_KEY
const voice = loadVoiceConfig(config.baseUrl)
const sandbox = config.sessionSecret ? loadSandboxConfig() : null
const mailbox =
  clientId && clientSecret && config.sessionSecret && tokenKey
    ? {
        clientId,
        clientSecret,
        baseUrl: config.baseUrl,
        stateSecret: config.sessionSecret,
        cipher: createTokenCipher(tokenKey),
        domain: allowedDomains[0],
      }
    : undefined
const gateway = gatewayConfig ? createModelGateway(gatewayConfig) : createUnconfiguredGateway()
const boardConfig = loadRequestBoardConfig()
const requestBoard = boardConfig ? createMcpRequestBoard(boardConfig) : undefined
const flows = createFlowsModule({
  pool,
  core,
  gateway,
  board: requestBoard,
  daysOff: async () =>
    (await pool.query<{ date: string }>('SELECT date FROM time_off_holidays')).rows.map((row) => row.date),
  timeZone: process.env.TIME_ZONE || undefined,
})
if (!boardConfig)
  console.warn('REQUEST_BOARD_MCP_URL is not set: flow requests are not mirrored to the request board')
const calendar = calendarConfig
  ? createGoogleCalendar(calendarConfig, async (id) => (await core.getPerson(id))?.workEmail)
  : createUnavailableCalendar()
const recorderConfig = calendarConfig ? loadRecorderConfig() : undefined
const recruiting = createRecruitingModule({
  pool,
  core,
  vault,
  gateway,
  policies: { draftForCandidate: (question) => policies.service.draftForCandidate(question) },
  baseUrl: config.baseUrl,
  messenger: createChannelMessenger({ whatsapp: whatsapp ? createWhatsAppMessenger(whatsapp) : undefined }),
  calendar,
  voice: voice ? { client: createVoiceClient(voice.apiKey), config: voice } : null,
  coding: sandbox
    ? {
        baseUrl: config.baseUrl,
        agentSecret: config.sessionSecret as string,
        sandbox: createEcsSandbox(sandbox, new ECSClient({ region: sandbox.region })),
        network: { proxyUrl: sandbox.proxyUrl, gatewayUrl: sandbox.gatewayUrl },
        upstream: gatewayConfig ? { baseUrl: gatewayConfig.baseUrl, apiKey: gatewayConfig.apiKey } : null,
      }
    : null,
  whatsapp,
  mailbox,
  admissionOf: async (applicationId) => {
    const request = await flows.engine.findOpen('admission', `application:${applicationId}`)
    if (!request) return null
    const steps = await flows.engine.stepsOf(request.id)
    return {
      requestId: request.id,
      steps: steps.map((step) => ({ key: step.key, name: step.definition.name, status: step.status })),
    }
  },
  sourcing: config.sessionSecret ? { baseUrl: config.baseUrl, secret: config.sessionSecret } : null,
  recorder: recorderConfig
    ? {
        client: createMeetingRecorder(recorderConfig),
        objects: createS3RecordingObjects(recorderConfig.bucket, createS3Client(recorderConfig.region)),
        transcriber: process.env.ELEVENLABS_API_KEY
          ? createElevenLabsTranscriber(process.env.ELEVENLABS_API_KEY)
          : null,
        guestEmail: recorderConfig.accountEmail,
      }
    : null,
  linkedIn:
    process.env.LINKEDIN_SERVICE_URL &&
    process.env.LINKEDIN_SERVICE_TOKEN &&
    process.env.LINKEDIN_WEBHOOK_SECRET
      ? {
          baseUrl: process.env.LINKEDIN_SERVICE_URL,
          token: process.env.LINKEDIN_SERVICE_TOKEN,
          webhookSecret: process.env.LINKEDIN_WEBHOOK_SECRET,
          access:
            process.env.LINKEDIN_ACCESS_CLIENT_ID && process.env.LINKEDIN_ACCESS_CLIENT_SECRET
              ? {
                  clientId: process.env.LINKEDIN_ACCESS_CLIENT_ID,
                  clientSecret: process.env.LINKEDIN_ACCESS_CLIENT_SECRET,
                }
              : null,
        }
      : null,
})
backgroundLoops.push(() => recruiting.startReferrals())
if (recorderConfig) backgroundLoops.push(() => recruiting.startRecorder())
if (calendarConfig) backgroundLoops.push(() => recruiting.startInterviewTimes())
if (gatewayConfig) {
  backgroundLoops.push(() => recruiting.startSourcing())
  backgroundLoops.push(() => recruiting.startInternal())
  backgroundLoops.push(() => recruiting.startScreening())
  backgroundLoops.push(() => recruiting.startRequests())
  if (mailbox) backgroundLoops.push(() => recruiting.startReplies())
  if (voice || sandbox) backgroundLoops.push(() => recruiting.startTrials(60_000))
  if (sandbox) backgroundLoops.push(() => recruiting.startCoding())
} else console.warn('AI_GATEWAY_API_KEY is not set: recruiting agents are off')
for (const [name, configured] of Object.entries({
  whatsapp,
  email: mailbox,
  calendar: calendarConfig,
  voice,
  coding: sandbox,
  'interview recorder': recorderConfig,
})) {
  if (!configured) console.warn(`recruiting ${name} channel is not configured`)
}
const signatreeConfig = loadSignatreeConfig()
if (!signatreeConfig) console.warn('signatree is not configured: admission contracts go by hand')
const admission = config.sessionSecret
  ? createAdmissionModule({
      directHire: (input) => recruiting.store.createDirectHire(input),
      engine: flows.engine,
      core,
      hires: recruiting.hires,
      calendar,
      gateway,
      actions: new AgentActionLog(pool),
      linkSecret: config.sessionSecret,
      baseUrl: config.baseUrl,
      emailDomain: allowedDomains[0] ?? null,
      signatree: signatreeConfig
        ? {
            client: createSignatree(signatreeConfig),
            templates: signatreeConfig.templates,
            areaId: signatreeConfig.areaId,
            companySigner: signatreeConfig.companySigner,
            witnesses: signatreeConfig.witnesses,
          }
        : undefined,
      access: {
        personAccess: (personId) => access.personAccess(personId),
        openTasks: async (personId) => {
          const person = await core.getPerson(personId)
          if (person) await access.service.reconcile(person)
        },
        openTasksFor: (personId) => access.openTasksFor(personId),
      },
      documentsWhatsApp: process.env.ADMISSION_WHATSAPP === 'on',
      documentsTemplate: process.env.ADMISSION_WHATSAPP_TEMPLATE || null,
      timeZone: process.env.TIME_ZONE || undefined,
      notify: async (personId, text) => {
        const person = await core.getPerson(personId)
        if (!slackConfig || !person || person.status === 'offboarded') return false
        const direct = createSlackDirect(slackConfig.botToken)
        const userId = await direct.userByEmail(person.workEmail.toLowerCase())
        if (!userId) return false
        await direct.direct(userId, { text })
        return true
      },
    })
  : undefined
if (admission) {
  recruiting.conversation.onHiredMessage((applicationId, message) =>
    admission.conversation.receive(applicationId, message),
  )
  recruiting.conversation.onHiredHandBack((applicationId) => admission.conversation.resume(applicationId))
  recruiting.onHired(admission.onHired)
  admission.listen(core.events)
} else console.warn('SESSION_SECRET is not set: admissions are off')
const careers = {
  page: createPublicCareers({ openings: recruiting.openingsSource }),
  reviewAlerts: createReviewAlerts(),
  pages: createPagesModule({ people: core, repository: createPostgresPagesRepository(pool) }),
}
if (!careers.page) console.warn('CAREERS_CONTENT is not set: the careers page is off')
if (!careers.reviewAlerts) console.warn('the employer review alert is not configured')
const time = createTimeModule({
  config: loadTimeConfig(),
  people: core,
  timeline: core,
  storage: { pool, vault },
})
const accountsConfig = loadAccountsConfig()
const accounts = createAccountsModule({ config: accountsConfig, people: core })
if (accounts.readings.configured.length === 0)
  console.warn('no account reader is configured: Acessos shows only what the people team marks')
accounts.start()
const access = createAccessModule({
  people: core,
  timeline: core,
  pool,
  readings: accounts.readings,
  executors: accounts.executors,
})
const techBotConfig = loadTechBotConfig()
const offboarding = createOffboardingModule({
  roles: { holders: (role) => sessions.holders(role) },
  engine: flows.engine,
  core,
  gateway,
  actions: new AgentActionLog(pool),
  calendar,
  access,
  techBot: techBotConfig
    ? {
        bot: createSlackTechBot(techBotConfig),
        async githubLogin(person) {
          const everyone = await core.listPeople()
          const people = everyone.some((item) => item.id === person.id) ? everyone : [...everyone, person]
          const logins = accounts.readings
            .accountsOf('github', people, person.id)
            .flatMap((account) => (account.login ? [account.login] : []))
          return logins.length === 1 ? (logins[0] ?? null) : null
        },
      }
    : undefined,
  timeZone: process.env.TIME_ZONE || undefined,
  maxWorkedNoticeDays: Number(process.env.OFFBOARDING_MAX_WORKED_NOTICE_DAYS) || undefined,
})
const learning = createLearningModule({ people: core, timeline: core, pool, config: loadLearningConfig() })
const slackConfig = loadSlackConfig()
if (slackConfig) {
  const timeOffNotices = {
    core,
    direct: createSlackDirect(slackConfig.botToken),
    baseUrl: config.baseUrl,
    roles: { holders: (role) => sessions.holders(role) } satisfies RoleHolders,
  }
  const notifyTimeOff = createTimeOffNotice(timeOffNotices)
  const notifyTimeOffDecision = createTimeOffDecisionNotice(timeOffNotices)
  time.onTimeOffRequested(async (request) => {
    await notifyTimeOff(request)
  })
  time.onTimeOffDecided(async (decision) => {
    await notifyTimeOffDecision(decision)
  })
  const notifyOpeningLeader = createOpeningLeaderNotice(timeOffNotices)
  recruiting.onLeaderNews(async (news) => {
    await notifyOpeningLeader(news)
  })
  const notifyReferrer = createReferralNotice(timeOffNotices)
  recruiting.onReferralNews((news) => notifyReferrer(news))
}
const sessions = new SessionStore(pool)
const handoff = {
  core,
  steps: (requestId: string) => flows.engine.stepsOf(requestId),
  roles: sessions,
  board: requestBoard,
  itBoard: process.env.IT_REQUEST_BOARD || null,
  direct: slackConfig ? createSlackDirect(slackConfig.botToken) : undefined,
  timeZone: process.env.TIME_ZONE || 'America/Sao_Paulo',
}
if (admission) flows.engine.addActions('admission', createHandoffActions(handoff, 'admission'))
if (admission && handoff.direct) admission.journey.connectSlack(handoff.direct)
flows.engine.addActions(
  'offboarding',
  offboarding.service.withRevocationApproval(createHandoffActions(handoff, 'offboarding')),
)
if (!handoff.itBoard)
  console.warn('IT_REQUEST_BOARD is not set: requests to IT stay as drafts for Gente to send')
const promotion = createPromotionModule({
  engine: flows.engine,
  core,
  gateway,
  actions: new AgentActionLog(pool),
  direct: slackConfig ? createSlackDirect(slackConfig.botToken) : undefined,
})
const launches = createLaunchesModule({ pool })
const complianceConfig = loadComplianceConfig()
const complianceS3 = complianceConfig ? createS3Client(complianceConfig.region) : undefined
const meetings = new ConversationStore(pool)
const conversationsToken = loadConversationsToken()
const listening = createListeningModule({
  pool,
  core,
  vault,
  roles: sessions,
  slack: slackConfig
    ? { direct: createSlackDirect(slackConfig.botToken), threads: new SlackThreads(pool) }
    : null,
  baseUrl: config.baseUrl,
  timeZone: process.env.TIME_ZONE || undefined,
  audio:
    complianceConfig && complianceS3
      ? {
          objects: createS3AudioObjects(complianceConfig.bucket, complianceS3),
          token: conversationsToken,
          keepAudio: loadKeepAudio(),
          meetingKnown: async (source, externalId) =>
            (await meetings.findConversation(source, externalId)) !== undefined,
        }
      : null,
})
backgroundLoops.push(() => listening.start())
const complianceVault =
  complianceConfig && complianceS3
    ? createComplianceVault({
        config: complianceConfig,
        kms: complianceConfig.keyId ? new KMSClient({ region: complianceConfig.region }) : undefined,
        s3: complianceS3,
        endToEnd: { holders: (participants) => listening.keys.caseHolders(participants) },
      })
    : null
const conversations = createConversationsModule({
  pool,
  core,
  vault,
  gateway,
  inboundToken: conversationsToken,
  slack: slackConfig ? { direct: createSlackDirect(slackConfig.botToken) } : null,
  baseUrl: config.baseUrl,
  launches: launches.store,
  calendar: calendarConfig ? createMeetingCalendar(calendarConfig.key) : null,
  agenda: {
    async agendaOf(personId) {
      const [plan, sharedFeedback] = await Promise.all([
        development.activePlanOf(personId),
        feedback.service.sharedCount(personId),
      ])
      return agendaLines({ plan, sharedFeedback })
    },
  },
  compliance: complianceVault,
  keepAudio: loadKeepAudio(),
  timeZone: process.env.TIME_ZONE || undefined,
})
if (!complianceConfig)
  console.warn('the compliance vault is not configured: conduct cases are not kept as evidence')
if (!conversations.hookRoutes)
  console.warn('CONVERSATIONS_INBOUND_TOKEN is not set: meeting recorders cannot send conversations')
if (!conversations.notices) console.warn('SLACK_BOT_TOKEN is not set: conversation reminders are off')
const evidence = createEvidenceModule({
  pool,
  core,
  accounts: accountsConfig,
  readings: accounts.readings,
  slackAvailable: () => slackConnections.available,
  conversations: conversations.service,
})
const reviews = createReviewsModule({
  pool,
  core,
  vault,
  gateway,
  hiring: {
    async applicationOf(personId) {
      const admissions = await flows.engine.ofPerson('admission', personId)
      const ref = admissions.find((request) => request.subjectRef.startsWith('application:'))?.subjectRef
      return ref ? ref.slice('application:'.length) : null
    },
    evidence: (applicationId) => recruiting.evidence.ofApplication(applicationId),
    partnerOf: (applicationId) => recruiting.evidence.partnerOf(applicationId),
  },
  activity: conversations.service,
  evidence: evidence.evidence,
  slack: slackConfig
    ? { direct: createSlackDirect(slackConfig.botToken), threads: new SlackThreads(pool) }
    : null,
  baseUrl: config.baseUrl,
  timeZone: process.env.TIME_ZONE || undefined,
})
reviews.listen(core.events)
const development = createDevelopmentModule({
  pool,
  core,
  vault,
  gateway,
  evidence: evidence.evidence,
  tracks: learning.service,
  slack: slackConfig ? { direct: createSlackDirect(slackConfig.botToken) } : null,
  baseUrl: config.baseUrl,
  timeZone: process.env.TIME_ZONE || undefined,
})
development.listen(core.events)
recruiting.internal.connect({
  signals: {
    inProbation: (personId) => reviews.inProbation(personId),
    lastReview: (personId) => reviews.performance.lastSigned(personId),
    aims: (personId) => development.service.aims(personId),
    probation: (personId) => reviews.lastProbation(personId),
    feedback: (personId) =>
      feedback.service.sharedNotes(personId, { agent: 'recruiting', purpose: 'internal_application' }),
  },
  direct: slackConfig ? createSlackDirect(slackConfig.botToken) : null,
})
const memory = createMemoryModule({
  pool,
  core,
  vault,
  gateway,
  baseUrl: config.baseUrl,
  timeZone: process.env.TIME_ZONE || undefined,
})
const pulse = createPulseModule({
  pool,
  core,
  vault,
  gateway,
  slack: slackConfig
    ? { direct: createSlackDirect(slackConfig.botToken), threads: new SlackThreads(pool) }
    : null,
  baseUrl: config.baseUrl,
  launches: launches.store,
  roles: sessions,
  slackClimate: slackConfig
    ? { botToken: slackConfig.botToken, connected: () => slackConnections.listConnected() }
    : null,
  timeZone: process.env.TIME_ZONE || undefined,
  personBrief: (personId) => memory.brief(personId),
})
const feedback = createFeedbackModule({
  pool,
  core,
  vault,
  gateway,
  launches: launches.store,
  slack: slackConfig
    ? { direct: createSlackDirect(slackConfig.botToken), threads: new SlackThreads(pool) }
    : null,
  baseUrl: config.baseUrl,
})
conversations.service.onNote(async (personId) => {
  await feedback.service.suggestAfterNote(personId)
})
const policies = createPoliciesModule({
  pool,
  core,
  gateway,
  slack: slackConfig ? createSlackDirect(slackConfig.botToken) : null,
  actions: new AgentActionLog(pool),
  baseUrl: config.baseUrl,
  timeZone: process.env.TIME_ZONE || undefined,
})
const gupy = createGupyModule({ pool })
if (!gupy.service.enabled) console.warn('GUPY_API_TOKEN is not set: the Gupy history import is off')
const insights = createInsightsModule({
  pool,
  core,
  launches: launches.store,
  systemReader: { personId: '00000000-0000-0000-0000-000000000000', roles: ['people_team'] },
  sources: {
    async funnel() {
      const openings = await recruiting.store.listOpenings({ status: 'open' })
      const facts = await recruiting.store.funnelFacts(openings.map((opening) => opening.id))
      return openings.map((opening) => ({
        id: opening.id,
        title: opening.title,
        team: opening.teamName,
        status: opening.status,
        hiringManagerId: opening.hiringManagerId,
        stages: opening.stages.map((stage) => ({ key: stage.key, name: stage.name, owner: stage.owner })),
        applications: facts.filter((fact) => fact.openingId === opening.id),
      }))
    },
    lateContacts: () => conversations.service.lateContacts(),
    async surveys(viewer) {
      return (await pulse.service.list(viewer)).map((survey) => ({
        id: survey.id,
        name: survey.name,
        status: survey.status,
        closesOn: survey.closesOn,
        invited: survey.counts.invited - survey.counts.unreachable,
        answered: survey.counts.answered,
      }))
    },
    async balances(viewer) {
      const board = await time.timeOff.board(viewer, { scope: 'company' })
      return board.balancesDue.map((balance) => ({
        personId: balance.personId,
        deadline: balance.deadline,
        scheduled: balance.scheduled !== null,
      }))
    },
  },
  slack: slackConfig ? createSlackDirect(slackConfig.botToken) : null,
  actions: new AgentActionLog(pool),
  baseUrl: config.baseUrl,
  timeZone: process.env.TIME_ZONE || undefined,
})
await conversations.seedStarter()
await flows.engine.seedStarters()
backgroundLoops.push(
  () => flows.engine.startTicker(),
  () => {
    flows.engine
      .wakeStale(new Set([...handoffSpecs.map((spec) => spec.key), 'draft_signature', 'prepare_access']))
      .then((woken) => {
        if (woken) console.log(`flow steps woken after boot: ${woken}`)
      })
      .catch((error: unknown) => console.error('flow wake after boot failed', error))
    flows.engine
      .refreshPendingNotes(pendingReadyNote)
      .then((refreshed) => {
        if (refreshed) console.log(`flow notes refreshed after boot: ${refreshed}`)
      })
      .catch((error: unknown) => console.error('flow note refresh after boot failed', error))
    flows.engine
      .refreshDueDates()
      .then((refreshed) => {
        if (refreshed) console.log(`flow deadlines moved to working days after boot: ${refreshed}`)
      })
      .catch((error: unknown) => console.error('flow deadline refresh after boot failed', error))
  },
  () => {
    new ComplianceStore(pool)
      .discardOpenedBefore(localDate(CONDUCT_JUDGE_CUTOFF, process.env.TIME_ZONE || 'America/Sao_Paulo'))
      .then((count) => console.log(`conduct cases before the cutoff discarded: ${count}`))
      .catch((error: unknown) => console.error('conduct case discard failed', error))
  },
  () => {
    new ListeningStore(pool)
      .ledger()
      .then((rows) => console.log(`listening reports by people: ${JSON.stringify(rows)}`))
      .catch((error: unknown) => console.error('listening report ledger failed', error))
    new ComplianceStore(pool)
      .dropCreatedBefore(AI_CASES_DROPPED_BEFORE)
      .then((dropped) => console.log(`conduct cases raised by the AI dropped: ${JSON.stringify(dropped)}`))
      .catch((error: unknown) => console.error('conduct case drop failed', error))
  },
  () => time.startSync(),
  () => learning.startDispatch(),
  () => reviews.start(),
  () => development.start(),
  () => pulse.start(),
  () => feedback.start(),
  () => conversations.start(),
  () => insights.start(),
  () => gupy.start(),
)
access.listen(core.events)
if (slackConfig) {
  const gateway = gatewayConfig ? createModelGateway(gatewayConfig) : createUnconfiguredGateway()
  const offboardingDoor = offboardingSlack({
    service: offboarding.service,
    engine: flows.engine,
    core,
    gateway,
    actions: new AgentActionLog(pool),
    viewerOf: (personId) => sessions.viewerOf(personId),
  })
  const promotionDoor = promotionSlack({
    service: promotion.service,
    engine: flows.engine,
    core,
    gateway,
    actions: new AgentActionLog(pool),
    viewerOf: (personId) => sessions.viewerOf(personId),
  })
  const flowSlack = new FlowSlack({
    engine: flows.engine,
    core,
    direct: createSlackDirect(slackConfig.botToken),
    threads: new SlackThreads(pool),
    roles: sessions,
    kinds: [offboardingDoor.kind, promotionDoor.kind],
  })
  backgroundLoops.push(() => flowSlack.start())
  const openingApproval = recruiting.approvalSlack({
    direct: createSlackDirect(slackConfig.botToken),
    channels: createSlackChannelList(slackConfig.botToken),
    threads: new SlackThreads(pool),
    roles: sessions,
    baseUrl: config.baseUrl,
  })
  backgroundLoops.push(() => openingApproval.start())
  const socketConfig = slackSocketConfig(slackConfig)
  if (socketConfig) {
    const slack = createSlackModule({
      config: socketConfig,
      pool,
      gateway,
      async viewerByEmail(email) {
        const people = await core.listPeople()
        const person = people.find((p) => p.workEmail.toLowerCase() === email && p.status !== 'offboarded')
        return person ? sessions.viewerOf(person.id) : undefined
      },
      handlers: [
        recruiting.slackHandler(config.baseUrl),
        openingApproval.handler(),
        reviews.slackHandler(),
        pulse.slackHandler(),
        feedback.slackHandler(),
        listening.slackHandler(),
        memory.slackHandler(),
        offboardingDoor.handler,
        promotionDoor.handler,
        flowSlack.handler(),
        ...policies.slackHandlers(),
        createTimeClockSlackHandler(time.clock),
      ],
      signInUrl: config.baseUrl,
    })
    backgroundLoops.push(() => slack.start())
  } else
    console.warn('SLACK_APP_TOKEN is not set: requests from Slack are off, outgoing messages still go out')
} else console.warn('SLACK_BOT_TOKEN is not set: Slack is off')
const slackConnectionsConfig = loadSlackConnectionsConfig()
const slackTokenKey = process.env.SLACK_TOKEN_KEY || tokenKey
const slackConnections =
  slackConnectionsConfig && slackConfig && config.sessionSecret && slackTokenKey
    ? createSlackConnections({
        config: slackConnectionsConfig,
        botToken: slackConfig.botToken,
        baseUrl: config.baseUrl,
        stateSecret: config.sessionSecret,
        cipher: createTokenCipher(slackTokenKey),
        store: new PostgresSlackConnectionStore(pool),
        people: core,
        sessions,
      })
    : createUnavailableSlackConnections()
if (slackConnections.available && slackConfig && climateNoticeEnabled(process.env)) {
  const connectionStore = new PostgresSlackConnectionStore(pool)
  void sendClimateNotice({
    connected: async () => connectionStore.listSealed(),
    notices: new PostgresSlackClimateNotices(pool),
    direct: createSlackDirect(slackConfig.botToken),
    people: core,
    baseUrl: config.baseUrl,
  }).then(
    (totals) => console.log(`slack climate notice: ${totals.sent} sent, ${totals.failed} failed`),
    () => console.error('slack climate notice failed'),
  )
}
if (!slackConnections.available)
  console.warn(
    'personal Slack connections are off: set SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, SLACK_BOT_TOKEN, SESSION_SECRET and SLACK_TOKEN_KEY (or RECRUITING_TOKEN_KEY)',
  )
if (complianceVault && slackConnections.available && gatewayConfig) {
  const climateSignals = pulse.signals
  const directConduct = new DirectConduct({
    connections: slackConnections,
    people: core,
    contacts: conversations.service,
    gateway,
    actions: new AgentActionLog(pool),
    compliance: { vault: complianceVault, store: new ComplianceStore(pool) },
    findings: new ConductFindingStore(pool),
    index: (field, value) => vault.index(field, value),
    onDay: climateSignals ? (day) => climateSignals.readDirectDay(day) : undefined,
    timeZone: process.env.TIME_ZONE || undefined,
  })
  backgroundLoops.push(() => directConduct.start())
}
const WARM_LIMIT_MS = 60_000
const bootedAt = Date.now()
let warmed = false
void conversations.keepCalendarsWarm().finally(() => {
  warmed = true
})
const app = createApp(
  {
    config,
    core,
    sessions,
    recruiting,
    flows,
    admission,
    offboarding,
    promotion,
    org: createOrgModule({ pool, core }),
    careers,
    time,
    access,
    photos: accounts.photoRoutes(core),
    learning,
    peopleImport: createPeopleImportRoutes({
      core,
      allowedDomains,
      today: () => localDay(new Date(), process.env.TIME_ZONE || 'America/Sao_Paulo'),
    }),
    conversations,
    mcp: { store: createPostgresOAuthStore(pool) },
    reviews,
    development,
    pulse,
    listening,
    memory,
    insights,
    gupy,
    policies,
    launches,
    feedback,
    evidenceSources: evidence.routes,
    agentWork: createAgentWorkApi({ source: new AgentActionLog(pool) }),
    slackConnections,
    theme: {
      api: createThemeApi(themeStore),
      publicRoutes: createPublicThemeRoutes(themeStore),
    },
  },
  () => warmed || Date.now() - bootedAt > WARM_LIMIT_MS,
)
if (!config.sessionSecret || !googleEnabled(config.google))
  console.warn('Google sign-in is not configured: MCP is off')
const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`colmeia listening on ${info.port}`)
})
runAsLeader({
  key: BACKGROUND_LOOPS_LOCK,
  connect: connectLockSession(config.databaseUrl),
  onLead() {
    console.log('this copy runs the background loops')
    for (const start of backgroundLoops) start()
  },
  onLost(error) {
    console.error('lost the background loops lock; exiting so another copy takes over', error)
    process.exit(1)
  },
})
const terminalRelay = recruiting.terminalRelay((req) => sessions.viewer(sessionTokenOf(req.headers.cookie)))
server.on('upgrade', (req, socket, head) => {
  terminalRelay(req, socket, head)
    .then((handled) => {
      if (!handled) socket.destroy()
    })
    .catch(() => socket.destroy())
})
