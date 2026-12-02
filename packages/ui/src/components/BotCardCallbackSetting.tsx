import { useState } from 'react'
import { Button, IconChevronRightOutlineRegular, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import type { CardCallbackStatus } from '../types.js'
import { NestedSettings, SettingRow } from './fields.js'

const DEFAULT_CALLBACK_CONSOLE_ORIGIN = 'https://open.feishu.cn'

function buildFallbackConsoleUrl(larkAppId: string, status?: CardCallbackStatus): string {
  if (status?.consoleUrl) return status.consoleUrl
  const cleanId = larkAppId.trim()
  return cleanId
    ? `${DEFAULT_CALLBACK_CONSOLE_ORIGIN}/app/${encodeURIComponent(cleanId)}/event?tab=callback`
    : `${DEFAULT_CALLBACK_CONSOLE_ORIGIN}/app`
}

export function BotCardCallbackSetting({
  botId,
  larkAppId,
  status,
  openPlatformAuthenticated,
  onSynced,
  onError,
}: {
  botId: string
  larkAppId: string
  status?: CardCallbackStatus
  openPlatformAuthenticated: boolean
  onSynced: () => Promise<void>
  onError: (msg: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [localStatus, setLocalStatus] = useState<CardCallbackStatus | undefined>(undefined)
  const effective = localStatus ?? status
  const readiness = effective?.status ?? 'unknown'
  const consoleUrl = buildFallbackConsoleUrl(larkAppId, effective)

  const handleSync = async () => {
    setBusy(true)
    onError('')
    try {
      const res = await bridgeApi.syncBotEvents(botId, { callbacksOnly: true })
      if (res.cardCallback) {
        setLocalStatus(res.cardCallback)
      }
      if (!res.result.synced || res.result.callbackReady === false) {
        onError(res.result.callbackError || res.result.message || '自动配置卡片回调未完成，请前往开放平台手动配置')
      }
      await onSynced()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCheck = async () => {
    setBusy(true)
    onError('')
    try {
      const res = await bridgeApi.syncBotProfile(botId)
      if (res.profile.cardCallback) {
        setLocalStatus(res.profile.cardCallback)
      }
      await onSynced()
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const primaryDesc =
    readiness === 'ready'
      ? '已开启长连接卡片回调（card.action.trigger），审批、提问与提醒按钮可直接响应'
      : readiness === 'missing'
        ? effective?.callbackType === 'webhook'
          ? '当前回调方式为 Webhook，需改为长连接并订阅 card.action.trigger 后卡片按钮才可点击'
          : effective?.autoSyncError
            ? `尚未生效卡片回调（${effective.autoSyncError}）`
            : '未订阅长连接卡片回调（card.action.trigger），点击审批/提问/提醒卡片按钮会被飞书拦截'
        : '用于响应审批、提问与提醒卡片按钮点击（暂未读取到回调状态）'

  return (
    <>
      <SettingRow title="卡片交互回调" desc={primaryDesc}>
        {readiness === 'ready' ? (
          <Tag tone="success">已就绪</Tag>
        ) : (
          <>
            <Tag tone={readiness === 'missing' ? 'warning' : 'quiet'}>
              {readiness === 'missing' ? '未配置' : '未检测'}
            </Tag>
            <Button
              size="sm"
              variant={readiness === 'missing' && openPlatformAuthenticated ? 'primary' : 'outline'}
              disabled={busy}
              onClick={() => void (openPlatformAuthenticated ? handleSync() : handleCheck())}
            >
              {busy ? '处理中…' : openPlatformAuthenticated ? '一键配置' : '检测状态'}
            </Button>
          </>
        )}
      </SettingRow>
      {readiness !== 'ready' && (
        <NestedSettings>
          <SettingRow
            title="开放平台手动配置"
            desc="请应用创建者打开链接（提示「应用不存在」先切左上角企业租户）→ 订阅方式选「使用长连接接收回调」→ 添加「卡片回传交互 (card.action.trigger)」→ 创建并发布版本"
          >
            <a
              href={consoleUrl}
              target="_blank"
              rel="noreferrer"
              className="fb-inline-jump"
            >
              <span>前往回调配置</span>
              <IconChevronRightOutlineRegular size={12} />
            </a>
          </SettingRow>
        </NestedSettings>
      )}
    </>
  )
}
