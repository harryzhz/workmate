import type { AgentDecision } from '../session-coordinator.js'
import type { InboundPipelineHost } from './turn-state-registry.js'

export async function formatReplyModelLabel(host: InboundPipelineHost,
  decision: Pick<AgentDecision, 'agentPreset' | 'runtimeProfileId' | 'model' | 'reasoningEffort'>): Promise<string> {
  const { agentPreset, model: explicitModel, runtimeProfileId, reasoningEffort } = decision
  const runtimeList = await host.runtimes.list().catch(() => [])
  const runtimeOpt = runtimeList.find((r) => r.id === agentPreset)
  const baseRuntimeLabel = runtimeOpt?.name ?? agentPreset
  const profileOpt = runtimeProfileId
    ? runtimeOpt?.profiles?.find((p) => p.id === runtimeProfileId)
    : undefined
  const runtimeLabel = runtimeProfileId
    ? `${baseRuntimeLabel} (${profileOpt?.name ?? runtimeProfileId})`
    : baseRuntimeLabel
  const launch = await host.runtimes
    .resolveAgentLaunch({
      agentPreset,
      ...(runtimeProfileId ? { runtimeProfileId } : {}),
      ...(explicitModel ? { explicitModel } : {}),
    })
    .catch(() => undefined)
  const modelId =
    launch?.model ||
    explicitModel ||
    (await host.runtimes
      .resolveDefaultModel(agentPreset, runtimeOpt?.defaultModel, runtimeProfileId)
      .catch(() => runtimeOpt?.defaultModel))
  if (!modelId) return runtimeLabel
  const provider =
    launch?.provider ?? runtimeOpt?.providerId ?? host.runtimes.providerFor(agentPreset)
  let modelLabel = modelId
  if (runtimeProfileId) {
    const profileModels = await host.runtimes
      .modelsForRuntime(agentPreset, runtimeProfileId)
      .catch(() => undefined)
    const hit = profileModels?.find((m) => m.id === modelId)
    if (hit?.name) modelLabel = hit.name
  }
  if (
    modelLabel === modelId &&
    provider &&
    typeof host.ctx.llm?.resolveModelInfo === 'function'
  ) {
    const resolved = await host.ctx.llm
      .resolveModelInfo(provider, modelId)
      .catch(() => undefined)
    if (resolved?.name) modelLabel = resolved.name
  }
  const effortText = reasoningEffort?.trim()
  const fullModel = effortText ? `${modelLabel} (${effortText})` : modelLabel
  return [runtimeLabel, fullModel].filter(Boolean).join(' · ')
}
