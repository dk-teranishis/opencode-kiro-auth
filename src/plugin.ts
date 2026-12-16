import { Model, Plugin, Provider } from '@opencode/plugin'
import { KIRO_CONSTANTS } from './constants.js'
import { AuthHandler } from './core/auth/auth-handler.js'
import { IdcAuthMethod } from './core/auth/idc-auth-method.js'
import { TokenRefresher } from './core/auth/token-refresher.js'
import { RequestHandler } from './core/request/request-handler.js'
import { AccountCache } from './infrastructure/database/account-cache.js'
import { AccountRepository } from './infrastructure/database/account-repository.js'
import { AccountManager } from './plugin/accounts.js'
import { describeAcpAuthStatus, registerAcpAuthIntegration } from './plugin/acp-auth.js'
import { ACP_PROVIDER_PACKAGE } from './plugin/acp-compatibility-gate.js'
import { discoverAcpModelIDs } from './plugin/acp-discovery.js'
import { registerAcpProviderHooks } from './plugin/acp-provider.js'
import { loadConfig } from './plugin/config/index.js'
import * as logger from './plugin/logger.js'
import { modelCatalog, type ModelCatalog } from './plugin/model-catalog.js'
import { buildModelRegistry } from './plugin/model-registry.js'
import { resolveKiroModel } from './plugin/models.js'
import { quotaSuffix } from './plugin/quota-suffix.js'
import { clearSdkClientCache } from './plugin/sdk-client.js'
import { kiroDb } from './plugin/storage/sqlite.js'
import { syncFromKiroCli } from './plugin/sync/kiro-cli.js'
import { writeUsageSnapshot } from './plugin/usage-snapshot.js'
import { formatWebSearchResults, kiroWebSearch } from './plugin/web-search.js'

type ToastFunction = (message: string, variant: string) => void

const KIRO_PROVIDER_ID = 'kiro'

// Register Kiro's server-side web search as a custom tool, when enabled and the
// active account is Pro (has a profileArn). Returns an empty object otherwise so
// nothing is advertised to the model on free accounts.
//
// The description is adapted from Kiro's own web_search tool spec so the model
// gets the same guidance on when to search and how to attribute results.
const WEB_SEARCH_DESCRIPTION = `Search the web using Kiro's built-in search engine. Returns titles, URLs, snippets, domains, and publish dates for a query. Billed as Kiro credits.

## When to Use
- The user asks for current or up-to-date information (pricing, versions, release notes, recent events, library APIs).
- Verifying facts that may have changed recently, or details likely newer than the model's training data.
- Looking up specifics of a library, framework, or tool that can't be reliably inferred from the codebase or context.

## When NOT to Use
- Basic concepts, historical facts, or well-established programming syntax the model already knows.
- Anything answerable from the current repository, files, or conversation. Search the codebase first.

## Query Tips
- Keep queries focused; the query MUST be 200 characters or fewer (longer queries are rejected).
- Rephrase the user's request into effective keywords. Run multiple focused searches for complex questions rather than one broad query.
- The snippets often contain enough to answer directly; only fetch a full page (via a separate fetch tool) when you need more detail.

## Using Results & Attribution
- Prioritize the most recently published, authoritative sources (prefer official docs over blogs; use the domain to judge authority).
- ALWAYS cite sources with inline links in the format [description](url).
- Paraphrase and summarize; do not reproduce more than ~30 consecutive words verbatim from any single source. Preserve factual accuracy while condensing.`

function buildModels(
  providerID: ReturnType<typeof Provider.ID.make>,
  availableRuntimeModels?: ReadonlySet<string>,
  catalog?: ModelCatalog
) {
  const registry = buildModelRegistry(catalog)
  if (availableRuntimeModels !== undefined) {
    // Why not `-thinking` twins: Kiro has no such model; ACP gets variants on the base model.
    for (const [id, entry] of Object.entries(registry)) {
      if (!id.endsWith('-thinking')) continue
      const { name: _name, ...reasoning } = entry as Record<string, unknown>
      const baseID = id.slice(0, -'-thinking'.length)
      if (registry[baseID]) registry[baseID] = { ...(registry[baseID] as object), ...reasoning }
      delete registry[id]
    }
  }
  return Object.entries(registry)
    .map(([modelID, legacy]) => {
      if (availableRuntimeModels !== undefined) {
        const runtimeModelID = resolveKiroModel(modelID)
        if (!availableRuntimeModels.has(runtimeModelID)) return undefined
      }
      const model = legacy as any
      // ACP lists only models with an effort ladder; the rest cannot change effort there.
      if (availableRuntimeModels !== undefined && Object.keys(model.variants ?? {}).length === 0)
        return undefined
      // ACP lists only models with an effort ladder; the rest cannot change effort there.
      if (availableRuntimeModels !== undefined && Object.keys(model.variants ?? {}).length === 0)
        return undefined
      const variants = Object.entries(model.variants ?? {}).map(([id, settings]) => ({
        id: Model.VariantID.make(id),
        settings:
          availableRuntimeModels !== undefined
            ? (settings as Record<string, unknown>)
            : { ...(settings as Record<string, unknown>), reasoningEffort: id }
      }))
      return {
        ...Model.Info.default(providerID, Model.ID.make(modelID)),
        name: model.name,
        ...(availableRuntimeModels === undefined ? { limit: model.limit } : {}),
        capabilities: { tools: true, input: model.modalities?.input ?? ['text'], output: ['text'] },
        variants,
        compatibility: model.reasoning
          ? { reasoningField: model.interleaved?.field ?? 'reasoning_content' }
          : undefined
      }
    })
    .filter((model): model is NonNullable<typeof model> => model !== undefined)
}

export const KiroOAuthPlugin = Plugin.define({
  id: KIRO_PROVIDER_ID,
  async setup(ctx) {
    const config = loadConfig(ctx.location.directory)

    if (config.transport === 'acp') {
      const { listModels, verifyAuthAsync } = await import('kiro-acp-ai-provider')
      const authStatus = await verifyAuthAsync()
      const authState = describeAcpAuthStatus(authStatus)
      const authCleanup = await registerAcpAuthIntegration(ctx, verifyAuthAsync)
      const discovery = authStatus.authenticated
        ? await discoverAcpModelIDs(
            ctx.location.directory,
            config.acp_model_discovery_timeout_ms,
            listModels
          )
        : { modelIDs: new Set<string>(), source: 'empty' as const }
      const providerID = Provider.ID.make(KIRO_PROVIDER_ID)
      await ctx.provider.transform((editor) => {
        editor.add({
          info: {
            ...Provider.Info.empty(providerID),
            name: 'Kiro (ACP)',
            activation: 'enabled',
            package: ACP_PROVIDER_PACKAGE,
            settings: {}
          },
          models: buildModels(providerID, discovery.modelIDs)
        })
      })

      logger.log('Kiro ACP transport enabled', { authState, modelDiscovery: discovery.source })
      const providerCleanup = await registerAcpProviderHooks(ctx, {
        directory: ctx.location.directory,
        config
      })
      return async () => {
        const errors: unknown[] = []
        for (const cleanup of [providerCleanup, authCleanup]) {
          try {
            await cleanup()
          } catch (error) {
            errors.push(error)
          }
        }
        if (errors.length > 0) throw new AggregateError(errors, 'Kiro ACP cleanup failed')
      }
    }

    const showToast: ToastFunction = (message, variant) => logger.log(`Kiro ${variant}: ${message}`)
    const repository = new AccountRepository(new AccountCache(60000))
    const accountManager = await AccountManager.loadFromDisk(config.account_selection_strategy)
    const authHandler = new AuthHandler(config, repository)
    authHandler.setAccountManager(accountManager)
    await authHandler.initialize(showToast as any)
    if (config.usage_tracking_enabled) writeUsageSnapshot(() => accountManager.getAccounts())

    const idcMethod = new IdcAuthMethod(config, repository, accountManager)
    const reauthenticate = async () => {
      const authorization = await idcMethod.authorize()
      await authorization.callback
      return true
    }
    const requestHandler = new RequestHandler(accountManager, config, repository, reauthenticate)
    const baseURL = KIRO_CONSTANTS.BASE_URL.replace('/generateAssistantResponse', '').replace(
      '{{region}}',
      config.default_region || 'us-east-1'
    )
    const providerID = Provider.ID.make(KIRO_PROVIDER_ID)
    const catalogAccount = accountManager.getAccounts().find((account) => account.isHealthy)
    let disposed = false

    await ctx.provider.transform((editor) => {
      const catalog = catalogAccount
        ? modelCatalog.get(accountManager.toAuthDetails(catalogAccount), catalogAccount.id)
        : undefined
      let suffix = ''
      if (config.show_usage_in_model_name) {
        const accounts = accountManager.getAccounts()
        try {
          suffix = quotaSuffix(accounts, kiroDb.usage.getQuotas())
        } catch {
          suffix = quotaSuffix(accounts)
        }
      }
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: 'Kiro',
          activation: 'enabled',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL }
        },
        models: buildModels(providerID, undefined, catalog).map((model) => ({
          ...model,
          name: model.name + suffix
        }))
      })
    })
    if (catalogAccount) {
      // Discovery can reuse a stored catalog without refreshing expired credentials.
      void modelCatalog
        .refresh(accountManager.toAuthDetails(catalogAccount), catalogAccount.id)
        .then((catalog) => (catalog && !disposed ? ctx.provider.reload() : undefined))
        .catch(() => {})
    }

    await ctx.integration.transform((editor) => {
      for (const method of authHandler.getIntegrationMethods()) editor.method.update(method as any)
    })

    await ctx.session.hook(
      'http.response',
      async (event) => {
        logger.log('Kiro native HTTP response intercepted', { kind: event.kind })
        event.response = await requestHandler.handle(
          event.request.clone(),
          undefined,
          showToast,
          event.sessionID
        )
      },
      { providerID: KIRO_PROVIDER_ID }
    )

    if (config.web_search_enabled && accountManager.getCurrentOrNext()?.profileArn) {
      const tokenRefresher = new TokenRefresher(config, accountManager, syncFromKiroCli, repository)
      await ctx.tool.transform((editor) => {
        editor.add({
          name: 'kiro_web_search',
          description: WEB_SEARCH_DESCRIPTION,
          input: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                maxLength: 200,
                description: 'The search query. Must be 200 characters or fewer.'
              }
            },
            required: ['query'],
            additionalProperties: false
          },
          async execute(input) {
            try {
              const results = await kiroWebSearch(
                accountManager,
                (input as { query: string }).query,
                tokenRefresher,
                showToast
              )
              return { content: formatWebSearchResults(results) }
            } catch (e) {
              return { content: `Web search failed: ${e instanceof Error ? e.message : String(e)}` }
            }
          }
        })
      })
    }
    return () => {
      disposed = true
      clearSdkClientCache()
      kiroDb.checkpoint()
    }
  }
})

export const createKiroPlugin = () => KiroOAuthPlugin
