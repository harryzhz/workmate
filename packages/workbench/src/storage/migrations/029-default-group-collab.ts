import type { SqlMigration } from './001-initial.js'

/**
 * Migration 029:
 * Upgrades existing `groups.config_json` collaboration settings to Plan B1 defaults
 * while strictly preserving explicit historical user choices:
 * 1. Existing `collab.enabled === true` without explicit `autoLocalPeers` gets
 *    `autoLocalPeers: false` so historical manual whitelists never silently absorb
 *    unchecked same-chat local bots.
 * 2. Missing `collab` or unmodified legacy default (`enabled: false`, empty `peers`,
 *    empty `coordinatorOpenId`, default `maxHops: 4`, default `multiMentionWaitSec: 8`,
 *    no `autoLocalPeers`) upgrades to `enabled: true, autoLocalPeers: true, excludedLocalBotIds: []`.
 * 3. Explicitly customized disabled rows (`enabled: false` with custom peers / coordinator /
 *    maxHops / multiMentionWaitSec) retain `enabled: false`.
 *
 * Strictly uses single quotes (SQLite DQS=0 safe) and `json('true')`/`json('false')`
 * so JSON boolean types remain intact for Zod validation.
 */
export const DEFAULT_GROUP_COLLAB_MIGRATION: SqlMigration = {
  version: 29,
  name: '029_default_group_collab',
  sql: `
UPDATE groups
SET config_json = json_set(
  config_json,
  '$.collab.autoLocalPeers', json('false'),
  '$.collab.excludedLocalBotIds',
  CASE
    WHEN json_type(config_json, '$.collab.excludedLocalBotIds') = 'array'
    THEN json(json_extract(config_json, '$.collab.excludedLocalBotIds'))
    ELSE json('[]')
  END
)
WHERE json_valid(config_json)
  AND json_type(config_json, '$.collab') = 'object'
  AND json_type(config_json, '$.collab.enabled') = 'true'
  AND json_type(config_json, '$.collab.autoLocalPeers') IS NULL;

UPDATE groups
SET config_json = json_set(
  config_json,
  '$.collab',
  json('{"enabled":true,"autoLocalPeers":true,"excludedLocalBotIds":[],"peers":[],"coordinatorOpenId":"","maxHops":4,"multiMentionWaitSec":8}')
)
WHERE json_valid(config_json)
  AND (
    json_type(config_json, '$.collab') IS NULL
    OR json_type(config_json, '$.collab') = 'null'
  );

UPDATE groups
SET config_json = json_set(
  config_json,
  '$.collab.enabled', json('true'),
  '$.collab.autoLocalPeers', json('true'),
  '$.collab.excludedLocalBotIds',
  CASE
    WHEN json_type(config_json, '$.collab.excludedLocalBotIds') = 'array'
    THEN json(json_extract(config_json, '$.collab.excludedLocalBotIds'))
    ELSE json('[]')
  END
)
WHERE json_valid(config_json)
  AND json_type(config_json, '$.collab') = 'object'
  AND json_type(config_json, '$.collab.enabled') = 'false'
  AND json_type(config_json, '$.collab.autoLocalPeers') IS NULL
  AND (
    json_type(config_json, '$.collab.peers') IS NULL
    OR json_type(config_json, '$.collab.peers') = 'null'
    OR (
      json_type(config_json, '$.collab.peers') = 'array'
      AND json_array_length(config_json, '$.collab.peers') = 0
    )
  )
  AND (
    json_type(config_json, '$.collab.coordinatorOpenId') IS NULL
    OR json_type(config_json, '$.collab.coordinatorOpenId') = 'null'
    OR TRIM(CAST(json_extract(config_json, '$.collab.coordinatorOpenId') AS TEXT)) = ''
  )
  AND (
    json_type(config_json, '$.collab.maxHops') IS NULL
    OR json_type(config_json, '$.collab.maxHops') = 'null'
    OR json_extract(config_json, '$.collab.maxHops') = 4
  )
  AND (
    json_type(config_json, '$.collab.multiMentionWaitSec') IS NULL
    OR json_type(config_json, '$.collab.multiMentionWaitSec') = 'null'
    OR json_extract(config_json, '$.collab.multiMentionWaitSec') = 8
  );
`,
}
