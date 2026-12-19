import { asNumber, asRecord, asString, type JsonRecord } from '@workmate/runtime-shared-stdio'

export interface AcpElicitationEnumOption {
  readonly const: string
  readonly title?: string
  readonly description?: string
}

export interface AcpElicitationItemsSchema {
  readonly type?: string
  readonly enum?: readonly string[]
  readonly anyOf?: readonly AcpElicitationEnumOption[]
}

export interface AcpElicitationPropertySchema {
  readonly type?: 'string' | 'number' | 'integer' | 'boolean' | 'array' | string
  readonly title?: string
  readonly description?: string
  readonly enum?: readonly string[]
  readonly enumNames?: readonly string[]
  readonly oneOf?: readonly AcpElicitationEnumOption[]
  readonly items?: AcpElicitationItemsSchema
  readonly default?: unknown
  readonly minLength?: number
  readonly maxLength?: number
  readonly minimum?: number
  readonly maximum?: number
  readonly format?: string
  readonly _meta?: Readonly<Record<string, unknown>>
}

export interface AcpElicitationRequestedSchema {
  readonly type: 'object'
  readonly properties: Readonly<Record<string, AcpElicitationPropertySchema>>
  readonly required?: readonly string[]
}

export interface AcpElicitationRequest {
  readonly mode: 'form' | 'url' | string
  readonly sessionId?: string
  readonly toolCallId?: string
  readonly message: string
  readonly requestedSchema?: AcpElicitationRequestedSchema
  readonly url?: string
  readonly elicitationId?: string
  readonly rawParams: unknown
}

export type AcpElicitationOutcome =
  | { readonly action: 'accept'; readonly content: Record<string, unknown> }
  | { readonly action: 'decline' }
  | { readonly action: 'cancel' }

function parseStringArray(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push(item)
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      out.push(String(item))
    } else if (typeof item === 'boolean') {
      out.push(String(item))
    }
  }
  return out.length > 0 ? out : undefined
}

function parseEnumOptions(raw: unknown): readonly AcpElicitationEnumOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: AcpElicitationEnumOption[] = []
  for (const entry of raw) {
    const rec = asRecord(entry)
    if (!rec) continue
    const rawConst = rec.const
    const constVal =
      typeof rawConst === 'string'
        ? rawConst
        : typeof rawConst === 'number' && Number.isFinite(rawConst)
          ? String(rawConst)
          : typeof rawConst === 'boolean'
            ? String(rawConst)
            : undefined
    if (constVal === undefined) continue
    const title = asString(rec.title)
    const description = asString(rec.description)
    out.push({
      const: constVal,
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

function parseSchemaType(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (Array.isArray(raw)) {
    for (const candidate of raw) {
      if (typeof candidate === 'string' && candidate.trim() && candidate.trim() !== 'null') {
        return candidate.trim()
      }
    }
  }
  return undefined
}

function parseItemsSchema(raw: unknown): AcpElicitationItemsSchema | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const type = parseSchemaType(rec.type)
  const enumVals = parseStringArray(rec.enum)
  const anyOf = parseEnumOptions(rec.anyOf ?? rec.oneOf)
  if (!type && !enumVals && !anyOf) return undefined
  return {
    ...(type ? { type } : {}),
    ...(enumVals ? { enum: enumVals } : {}),
    ...(anyOf ? { anyOf } : {}),
  }
}

function parsePropertySchema(raw: unknown): AcpElicitationPropertySchema | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const type = parseSchemaType(rec.type)
  const title = asString(rec.title)
  const description = asString(rec.description)
  const enumVals = parseStringArray(rec.enum)
  const enumNames = parseStringArray(rec.enumNames)
  const oneOf = parseEnumOptions(rec.oneOf ?? rec.anyOf)
  const items = parseItemsSchema(rec.items)
  const minLength = asNumber(rec.minLength)
  const maxLength = asNumber(rec.maxLength)
  const minimum = asNumber(rec.minimum)
  const maximum = asNumber(rec.maximum)
  const format = asString(rec.format)
  const meta = asRecord(rec._meta)
  return {
    ...(type ? { type } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(enumVals ? { enum: enumVals } : {}),
    ...(enumNames ? { enumNames } : {}),
    ...(oneOf ? { oneOf } : {}),
    ...(items ? { items } : {}),
    ...('default' in rec ? { default: rec.default } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(format ? { format } : {}),
    ...(meta ? { _meta: meta } : {}),
  }
}

function parseRequestedSchema(raw: unknown): AcpElicitationRequestedSchema | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const rawType = parseSchemaType(rec.type)
  if (rawType && rawType !== 'object') return undefined
  const rawProps = asRecord(rec.properties)
  if (!rawProps) return undefined

  const properties: Record<string, AcpElicitationPropertySchema> = {}
  for (const [key, value] of Object.entries(rawProps)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    const parsed = parsePropertySchema(value)
    if (parsed) {
      properties[key] = parsed
    }
  }
  const requiredRaw = Array.isArray(rec.required) ? rec.required : undefined
  const required = requiredRaw
    ? [...new Set(requiredRaw.filter((k): k is string => typeof k === 'string' && k.length > 0))]
    : undefined

  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  }
}

function resolveScope(root: JsonRecord): { readonly sessionId?: string; readonly toolCallId?: string } {
  const scope = asRecord(root.scope)
  const sessionId = asString(root.sessionId) ?? asString(scope?.sessionId)
  const toolCallId = asString(root.toolCallId) ?? asString(scope?.toolCallId)
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
  }
}

/**
 * Normalizes an incoming ACP `elicitation/create` JSON-RPC request parameter object.
 * Supports both top-level `sessionId`/`toolCallId` and nested `scope` representations.
 */
export function normalizeAcpElicitationRequest(params: unknown): AcpElicitationRequest {
  const root = asRecord(params) ?? {}
  const { sessionId, toolCallId } = resolveScope(root)
  const requestedSchema = parseRequestedSchema(root.requestedSchema)
  const url = asString(root.url)
  const elicitationId = asString(root.elicitationId)
  const rawMode = asString(root.mode)?.trim()
  const mode = rawMode || (requestedSchema ? 'form' : url ? 'url' : '')
  const message = asString(root.message) ?? ''

  return {
    mode,
    ...(sessionId ? { sessionId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    message,
    ...(requestedSchema ? { requestedSchema } : {}),
    ...(url ? { url } : {}),
    ...(elicitationId ? { elicitationId } : {}),
    rawParams: params,
  }
}
