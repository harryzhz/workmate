import type {
  AskUserQuestionAnswer,
  AskUserQuestionItem,
  AskUserQuestionOption,
} from '@deepseek-ai/dsh-user-questions'
import type {
  AcpElicitationEnumOption,
  AcpElicitationOutcome,
  AcpElicitationPropertySchema,
  AcpElicitationRequest,
} from '@workmate/runtime-acp'

export interface AcpMappedAskUserQuestion extends AskUserQuestionItem {
  readonly required?: boolean
}

export type AcpElicitationFieldKind =
  | 'single_select'
  | 'multi_select'
  | 'boolean'
  | 'free_text'
  | 'number'
  | 'integer'

export interface AcpElicitationFieldMapping {
  readonly questionId: string
  readonly primaryKey: string
  readonly companionKey?: string
  readonly kind: AcpElicitationFieldKind
  readonly labelToConst?: ReadonlyMap<string, string | boolean>
  readonly isStringEnum?: boolean
}

export interface AcpElicitationMappingPlan {
  readonly fields: readonly AcpElicitationFieldMapping[]
}

export interface AcpElicitationMappedQuestions {
  readonly questions: readonly AcpMappedAskUserQuestion[]
  readonly plan: AcpElicitationMappingPlan
}

const GENERIC_TOP_MESSAGE_RES: readonly RegExp[] = [
  /^(?:please\s+)?answer\s+the\s+following\s+questions?[.。:：]?$/i,
  /^请回答以下问题[.。:：]?$/,
  /^please\s+provide\s+(?:the\s+following\s+)?(?:details|information)[.。:：]?$/i,
]

const INDEXED_KEY_RE = /^([a-zA-Z_-]+?)(\d+)$/
const COMPANION_SUFFIX_RE = /^(.+)_(other|custom)$/i
const MULTI_CUSTOM_SPLIT_RE = /[,，、\r\n]+/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isGenericTopMessage(message: string): boolean {
  const clean = message.trim()
  if (!clean) return true
  return GENERIC_TOP_MESSAGE_RES.some((re) => re.test(clean))
}

function isSelectableSchema(prop: AcpElicitationPropertySchema): boolean {
  if (prop.type === 'array' && (prop.items?.anyOf?.length || prop.items?.enum?.length)) {
    return true
  }
  return Boolean(prop.oneOf?.length || prop.enum?.length)
}

function isFreeTextSchema(prop: AcpElicitationPropertySchema): boolean {
  if (prop.type && prop.type !== 'string') return false
  return !prop.oneOf?.length && !prop.enum?.length && !prop.items
}

function readExplicitCompanionTarget(prop: AcpElicitationPropertySchema): string | undefined {
  const meta = prop._meta
  if (!isPlainRecord(meta)) return undefined
  const jetbrains = isPlainRecord(meta.jetbrains) ? meta.jetbrains : undefined
  const air = isPlainRecord(jetbrains?.air) ? jetbrains.air : undefined
  const customAnswer = isPlainRecord(air?.customAnswer) ? air.customAnswer : undefined
  const questionId = customAnswer?.questionId
  return typeof questionId === 'string' && questionId.trim() ? questionId.trim() : undefined
}

function pairCompanionFields(
  properties: Readonly<Record<string, AcpElicitationPropertySchema>>,
): {
  readonly companionByPrimary: ReadonlyMap<string, string>
  readonly foldedKeys: ReadonlySet<string>
} {
  const companionByPrimary = new Map<string, string>()
  const foldedKeys = new Set<string>()
  const entries = Object.entries(properties)

  // Pass 1: explicit `_meta.jetbrains.air.customAnswer.questionId` links take precedence.
  for (const [key, prop] of entries) {
    if (!isFreeTextSchema(prop)) continue
    const target = readExplicitCompanionTarget(prop)
    if (!target || target === key) continue
    if (!Object.prototype.hasOwnProperty.call(properties, target)) continue
    if (companionByPrimary.has(target)) continue
    companionByPrimary.set(target, key)
    foldedKeys.add(key)
  }

  // Pass 2: standard naming convention `<selectKey>_other` / `<selectKey>_custom`.
  for (const [key, prop] of entries) {
    if (foldedKeys.has(key) || !isFreeTextSchema(prop)) continue
    const match = COMPANION_SUFFIX_RE.exec(key)
    const primary = match?.[1]
    if (!primary || primary === key) continue
    const targetProp = properties[primary]
    if (!targetProp || !isSelectableSchema(targetProp)) continue
    if (companionByPrimary.has(primary)) continue
    companionByPrimary.set(primary, key)
    foldedKeys.add(key)
  }

  return { companionByPrimary, foldedKeys }
}

/**
 * Sorts numeric-indexed schema keys (`q1`..`q10`, `question_0`..`question_10`) by
 * numeric value within each prefix group while preserving non-indexed key positions.
 */
function sortSchemaKeysNaturally(keys: readonly string[]): string[] {
  const result = [...keys]
  const groups = new Map<string, { slots: number[]; items: Array<{ key: string; num: number }> }>()

  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!
    const match = INDEXED_KEY_RE.exec(key)
    if (!match) continue
    const prefix = match[1]!
    const num = Number(match[2]!)
    if (!Number.isSafeInteger(num)) continue
    let group = groups.get(prefix)
    if (!group) {
      group = { slots: [], items: [] }
      groups.set(prefix, group)
    }
    group.slots.push(i)
    group.items.push({ key, num })
  }

  for (const group of groups.values()) {
    if (group.items.length <= 1) continue
    group.items.sort((a, b) => a.num - b.num)
    for (let i = 0; i < group.slots.length; i += 1) {
      result[group.slots[i]!] = group.items[i]!.key
    }
  }
  return result
}

interface RawOptionEntry {
  readonly constVal: string | boolean
  readonly label: string
  readonly description?: string
}

function buildDistinctOptions(rawEntries: readonly RawOptionEntry[]): {
  readonly options: AskUserQuestionOption[]
  readonly labelToConst: Map<string, string | boolean>
} {
  const usedLabels = new Set<string>()
  const options: AskUserQuestionOption[] = []
  const labelToConst = new Map<string, string | boolean>()

  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i]!
    const baseLabel = entry.label.trim() || String(entry.constVal)
    let label = baseLabel
    if (usedLabels.has(label)) {
      const withConst = `${baseLabel} (${String(entry.constVal)})`
      label = usedLabels.has(withConst) ? `${baseLabel} #${i + 1}` : withConst
    }
    usedLabels.add(label)
    labelToConst.set(label, entry.constVal)
    options.push({
      label,
      ...(entry.description?.trim() ? { description: entry.description.trim() } : {}),
    })
  }
  return { options, labelToConst }
}

function extractEnumOptionEntries(
  items: readonly AcpElicitationEnumOption[],
): RawOptionEntry[] {
  return items.map((opt) => ({
    constVal: opt.const,
    label: opt.title?.trim() || opt.const,
    ...(opt.description?.trim() ? { description: opt.description.trim() } : {}),
  }))
}

function extractPlainEnumEntries(
  values: readonly string[],
  names?: readonly string[],
): RawOptionEntry[] {
  return values.map((val, idx) => ({
    constVal: val,
    label: names?.[idx]?.trim() || val,
  }))
}

function resolveQuestionCopy(
  key: string,
  prop: AcpElicitationPropertySchema,
  index: number,
  total: number,
  meaningfulTopMessage: string | undefined,
): { readonly question: string; readonly header?: string; readonly detail?: string } {
  const rawTitle = prop.title?.trim() || ''
  const rawDesc = prop.description?.trim() || ''

  if (total === 1) {
    const question = rawDesc || meaningfulTopMessage || rawTitle || key
    const header = rawTitle && rawTitle !== question ? rawTitle : undefined
    const detail =
      rawDesc && meaningfulTopMessage && meaningfulTopMessage !== rawDesc && meaningfulTopMessage !== rawTitle
        ? meaningfulTopMessage
        : undefined
    return {
      question,
      ...(header ? { header } : {}),
      ...(detail ? { detail } : {}),
    }
  }

  const question = rawDesc || rawTitle || key
  const header = rawTitle && rawTitle !== question && rawTitle.length <= 40 ? rawTitle : undefined
  const detail =
    index === 0 && meaningfulTopMessage && meaningfulTopMessage !== question && meaningfulTopMessage !== rawTitle
      ? meaningfulTopMessage
      : undefined
  return {
    question,
    ...(header ? { header } : {}),
    ...(detail ? { detail } : {}),
  }
}

/**
 * Pure JSON Schema-driven mapper from an ACP `elicitation/create` form request to
 * WorkMate `AskUserQuestionItem[]` plus a lossless reverse mapping plan.
 */
export function mapAcpElicitationToQuestions(
  request: AcpElicitationRequest,
): AcpElicitationMappedQuestions {
  const properties = request.requestedSchema?.properties
  if (!properties) {
    return { questions: [], plan: { fields: [] } }
  }

  const requiredSet = new Set(request.requestedSchema?.required ?? [])
  const { companionByPrimary, foldedKeys } = pairCompanionFields(properties)
  const primaryKeys = sortSchemaKeysNaturally(
    Object.keys(properties).filter((key) => !foldedKeys.has(key)),
  )

  const trimmedTop = request.message.trim()
  const meaningfulTopMessage = isGenericTopMessage(trimmedTop) ? undefined : trimmedTop

  const questions: AcpMappedAskUserQuestion[] = []
  const fields: AcpElicitationFieldMapping[] = []

  for (let i = 0; i < primaryKeys.length; i += 1) {
    const key = primaryKeys[i]!
    const prop = properties[key]!
    const companionKey = companionByPrimary.get(key)
    const required = requiredSet.has(key)
    const copy = resolveQuestionCopy(key, prop, i, primaryKeys.length, meaningfulTopMessage)

    if (prop.type === 'array' && (prop.items?.anyOf?.length || prop.items?.enum?.length)) {
      const rawEntries = prop.items.anyOf?.length
        ? extractEnumOptionEntries(prop.items.anyOf)
        : extractPlainEnumEntries(prop.items.enum ?? [])
      const { options, labelToConst } = buildDistinctOptions(rawEntries)
      questions.push({
        id: key,
        ...copy,
        options,
        multiSelect: true,
        ...(required ? { required: true } : {}),
      })
      fields.push({
        questionId: key,
        primaryKey: key,
        ...(companionKey ? { companionKey } : {}),
        kind: 'multi_select',
        labelToConst,
        isStringEnum: true,
      })
      continue
    }

    if (prop.oneOf?.length || prop.enum?.length) {
      const rawEntries = prop.oneOf?.length
        ? extractEnumOptionEntries(prop.oneOf)
        : extractPlainEnumEntries(prop.enum ?? [], prop.enumNames)
      const { options, labelToConst } = buildDistinctOptions(rawEntries)
      questions.push({
        id: key,
        ...copy,
        options,
        ...(required ? { required: true } : {}),
      })
      fields.push({
        questionId: key,
        primaryKey: key,
        ...(companionKey ? { companionKey } : {}),
        kind: 'single_select',
        labelToConst,
        isStringEnum: true,
      })
      continue
    }

    if (prop.type === 'boolean') {
      const { options, labelToConst } = buildDistinctOptions([
        { constVal: true, label: '是' },
        { constVal: false, label: '否' },
      ])
      questions.push({
        id: key,
        ...copy,
        options,
        ...(required ? { required: true } : {}),
      })
      fields.push({
        questionId: key,
        primaryKey: key,
        ...(companionKey ? { companionKey } : {}),
        kind: 'boolean',
        labelToConst,
      })
      continue
    }

    const kind: AcpElicitationFieldKind =
      prop.type === 'integer' ? 'integer' : prop.type === 'number' ? 'number' : 'free_text'
    questions.push({
      id: key,
      ...copy,
      ...(required ? { required: true } : {}),
    })
    fields.push({
      questionId: key,
      primaryKey: key,
      ...(companionKey ? { companionKey } : {}),
      kind,
    })
  }

  return { questions, plan: { fields } }
}

function parseBooleanText(raw: string): boolean | undefined {
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '是' || normalized === 'yes' || normalized === '1') {
    return true
  }
  if (normalized === 'false' || normalized === '否' || normalized === 'no' || normalized === '0') {
    return false
  }
  return undefined
}

function splitCustomMultiItems(raw: string): string[] {
  return raw
    .split(MULTI_CUSTOM_SPLIT_RE)
    .map((part) => part.trim())
    .filter(Boolean)
}

function applySingleSelectAnswer(
  field: AcpElicitationFieldMapping,
  selected: readonly string[],
  custom: string,
  content: Record<string, unknown>,
): void {
  if (selected.length > 0) {
    const label = selected[0]!
    content[field.primaryKey] = field.labelToConst?.get(label) ?? label
  }
  if (custom) {
    if (field.companionKey) {
      content[field.companionKey] = custom
    } else if (selected.length === 0 && field.isStringEnum) {
      content[field.primaryKey] = custom
    }
  }
}

function applyMultiSelectAnswer(
  field: AcpElicitationFieldMapping,
  selected: readonly string[],
  custom: string,
  content: Record<string, unknown>,
): void {
  const mappedSelected = selected.map((label) => String(field.labelToConst?.get(label) ?? label))
  if (field.companionKey) {
    if (mappedSelected.length > 0 || custom) {
      content[field.primaryKey] = mappedSelected
    }
    if (custom) {
      content[field.companionKey] = custom
    }
    return
  }
  const merged = [...mappedSelected]
  if (custom) {
    for (const extra of splitCustomMultiItems(custom)) {
      if (!merged.includes(extra)) merged.push(extra)
    }
  }
  if (merged.length > 0) {
    content[field.primaryKey] = merged
  }
}

/**
 * Maps a `UserQuestionService` answer batch back into a lossless ACP `elicitation/create`
 * outcome (`accept` with original `const` values / companion fields, or `decline` on skip).
 */
export function mapAskAnswersToElicitationOutcome(
  plan: AcpElicitationMappingPlan,
  result: AskUserQuestionAnswer,
): AcpElicitationOutcome {
  const answerById = new Map(result.answers.map((a) => [a.id, a]))
  const hasAnyAnswer = plan.fields.some((field) => {
    const ans = answerById.get(field.questionId)
    if (!ans) return false
    return ans.selected.length > 0 || Boolean(ans.custom?.trim())
  })
  if (!hasAnyAnswer) {
    return { action: 'decline' }
  }

  const content: Record<string, unknown> = {}
  for (const field of plan.fields) {
    const ans = answerById.get(field.questionId)
    if (!ans) continue
    const selected = ans.selected.map((s) => s.trim()).filter(Boolean)
    const custom = ans.custom?.trim() ?? ''
    if (selected.length === 0 && !custom) continue

    if (field.kind === 'single_select') {
      applySingleSelectAnswer(field, selected, custom, content)
    } else if (field.kind === 'multi_select') {
      applyMultiSelectAnswer(field, selected, custom, content)
    } else if (field.kind === 'boolean') {
      const fromSelect = selected.length > 0 ? field.labelToConst?.get(selected[0]!) : undefined
      if (typeof fromSelect === 'boolean') {
        content[field.primaryKey] = fromSelect
      } else if (custom) {
        const parsed = parseBooleanText(custom)
        if (parsed !== undefined) content[field.primaryKey] = parsed
      }
    } else if (field.kind === 'number' || field.kind === 'integer') {
      const raw = custom || selected[0] || ''
      const parsed = Number(raw)
      if (Number.isFinite(parsed) && (field.kind === 'number' || Number.isInteger(parsed))) {
        content[field.primaryKey] = parsed
      }
    } else {
      const text = custom || selected.join('、')
      if (text) {
        content[field.primaryKey] = text
      }
    }
  }

  if (Object.keys(content).length === 0) {
    return { action: 'decline' }
  }
  return { action: 'accept', content }
}
