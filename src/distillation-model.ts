import type { Api, Model } from '@earendil-works/pi-ai'

export interface ModelCatalog {
  find(provider: string, modelId: string): Model<Api> | undefined
  getAvailable(): Model<Api>[]
}

export interface DistillationModelOptions {
  catalog: ModelCatalog
  configModel?: string
  env: NodeJS.ProcessEnv
  sessionModel: Model<Api> | undefined
}

export function resolveDistillationModel(
  { catalog, configModel, env, sessionModel }: DistillationModelOptions,
): Model<Api> {
  const override = env['PI_MEMSEARCH_CAPTURE_MODEL']
  if (override) return resolveReference(catalog, override, 'PI_MEMSEARCH_CAPTURE_MODEL')
  if (configModel) return resolveReference(catalog, configModel, 'plugins.pi.summarize.model')

  const cheapest = catalog
    .getAvailable()
    .filter((model) => model.provider === sessionModel?.provider)
    .sort(byCostThenId)[0]
  if (cheapest) return cheapest
  if (sessionModel) return sessionModel
  throw new Error('no model available for distillation: no session model and no PI_MEMSEARCH_CAPTURE_MODEL set')
}

function resolveReference(catalog: ModelCatalog, reference: string, source: string): Model<Api> {
  const slash = reference.indexOf('/')
  const model = slash === -1
    ? catalog.getAvailable().find((candidate) => candidate.id === reference)
    : catalog.find(reference.slice(0, slash), reference.slice(slash + 1))
  if (!model) throw new Error(`capture model '${reference}' not found in the model registry (set by ${source})`)
  return model
}

function byCostThenId(a: Model<Api>, b: Model<Api>): number {
  return a.cost.input + a.cost.output - (b.cost.input + b.cost.output) || a.id.localeCompare(b.id)
}
