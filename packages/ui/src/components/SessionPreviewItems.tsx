import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  DisclosureRow,
  IconBrowseOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCodeOutlineRegular,
  IconContextInjectionOutlineRegular,
  IconEditOutlineRegular,
  IconGlobeOutlineRegular,
  IconSearchOutlineRegular,
  IconThinkOutlineRegular,
  MarkdownText,
  TerminalBlock,
  UserMessageBubble,
  type TerminalBlockLabels,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionPreviewItem } from '../types.js'
import {
  summarizeToolCallPreview,
  type PreviewTimelineBlock,
} from '../views/dreaming-history-model.js'
import {
  extractCleanInputExcerpt,
  extractShellCommandFromTool,
  unwrapShellToolOutput,
} from './session-preview-width.js'

const PREVIEW_MARKDOWN_LABELS = {
  code: { copyLabel: '复制', copiedLabel: '已复制' },
  footnotes: '脚注',
} as const

const PREVIEW_TERMINAL_LABELS: TerminalBlockLabels = {
  commandLine: (line) => `命令第 ${line} 行`,
  signal: (signal) => `信号 ${signal}`,
  exitCode: (exitCode) => `退出码 ${exitCode}`,
  noExitCode: '异常终止',
  running: '运行中',
  failed: '失败',
  done: '已完成',
  copy: '复制',
  copied: '已复制',
  noOutput: '无输出',
  collapseAria: '收起完整输出',
  collapse: '收起',
  expandAria: (hidden) => `展开其余 ${hidden} 行输出`,
  expand: (hidden) => `展开其余 ${hidden} 行`,
}

function formatPrettyJsonOrText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2)
    } catch {
      return trimmed
    }
  }
  return trimmed
}

function resolveToolIcon(toolName: string): ReactNode {
  const name = toolName.trim().toLowerCase()
  if (/(^|[.:/_-])(read|view|file|cat|list|ls)($|[.:/_-])/.test(name)) {
    return <IconBrowseOutlineRegular size={14} />
  }
  if (/(^|[.:/_-])(search|grep|glob|find|rg)($|[.:/_-])/.test(name)) {
    return <IconSearchOutlineRegular size={14} />
  }
  if (/(^|[.:/_-])(web|fetch|http|curl|browse)($|[.:/_-])/.test(name)) {
    return <IconGlobeOutlineRegular size={14} />
  }
  if (/(^|[.:/_-])(edit|write|patch|replace|create|delete)($|[.:/_-])/.test(name)) {
    return <IconEditOutlineRegular size={14} />
  }
  return <IconCodeOutlineRegular size={14} />
}

export function UserInputMessageRow({ item }: { readonly item: SessionPreviewItem }) {
  const text = item.text ?? ''
  // Always collapsed by default so users can scan replies first and expand any input on demand.
  const [open, setOpen] = useState(false)
  const excerpt = useMemo(() => extractCleanInputExcerpt(text, 88) || '点击展开查看输入消息', [text])
  const charCountLabel = `${text.length.toLocaleString('zh-CN')} 字`

  if (item.synthetic) {
    return (
      <div className="fb-sp-context-row">
        <DisclosureRow
          icon={<IconContextInjectionOutlineRegular size={14} />}
          title="上下文注入"
          open={open}
          expandable
          expandOnRowClick
          previewChevron
          keepContentWhenOpen
          onToggle={() => setOpen((v) => !v)}
          collapsedContent={
            <>
              <span className="fb-sp-dot-sep" aria-hidden="true" />
              <span className="fb-sp-row-summary" title={excerpt}>
                {excerpt}
              </span>
              <span className="fb-sp-dot-sep" aria-hidden="true" />
              <span className="fb-sp-row-count fb-num">{charCountLabel}</span>
            </>
          }
        >
          <pre className="fb-sp-context-body">{text}</pre>
        </DisclosureRow>
      </div>
    )
  }

  return (
    <div className="fb-sp-user-row">
      <UserMessageBubble
        className="fb-sp-user-bubble"
        data-expanded={open ? '' : undefined}
      >
        <button
          type="button"
          className="fb-sp-user-toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="fb-sp-user-tag">输入消息</span>
          {!open && (
            <span className="fb-sp-user-excerpt" title={excerpt}>
              {excerpt}
            </span>
          )}
          <span className="fb-sp-user-meta fb-num">{charCountLabel}</span>
          <span className="fb-sp-user-caret" aria-hidden="true">
            {open ? (
              <IconChevronUpOutlineRegular size={13} />
            ) : (
              <IconChevronDownOutlineRegular size={13} />
            )}
          </span>
        </button>
        {open && <div className="fb-sp-user-body">{text}</div>}
      </UserMessageBubble>
    </div>
  )
}

export function ReasoningDisclosureRow({
  text,
  defaultOpen = false,
}: {
  readonly text: string
  readonly defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  useEffect(() => {
    setOpen(defaultOpen)
  }, [defaultOpen])

  const summary = useMemo(() => extractCleanInputExcerpt(text, 90), [text])

  return (
    <div className="fb-sp-process-row">
      <DisclosureRow
        icon={<IconThinkOutlineRegular size={14} />}
        title="思考过程"
        open={open}
        expandable
        expandOnRowClick
        previewChevron
        onToggle={() => setOpen((v) => !v)}
        collapsedContent={
          <>
            {summary && (
              <>
                <span className="fb-sp-dot-sep" aria-hidden="true" />
                <span className="fb-sp-row-summary" title={summary}>
                  {summary}
                </span>
              </>
            )}
            <span className="fb-sp-dot-sep" aria-hidden="true" />
            <span className="fb-sp-row-count fb-num">{text.length.toLocaleString('zh-CN')} 字</span>
          </>
        }
      >
        <div className="fb-sp-reasoning-body">{text}</div>
      </DisclosureRow>
    </div>
  )
}

export function ToolDisclosureRow({
  item,
  forceOpen,
}: {
  readonly item: SessionPreviewItem
  readonly forceOpen?: boolean
}) {
  const [open, setOpen] = useState(false)
  const tool = item.tool
  const shellCmd = useMemo(() => (tool ? extractShellCommandFromTool(tool) : null), [tool])
  if (!tool) return null

  const isOpen = forceOpen ? true : open
  const preview = summarizeToolCallPreview(tool)
  const hasDetail = Boolean(tool.arguments.trim() || tool.result?.trim() || tool.errorMessage)
  const icon = resolveToolIcon(tool.name)

  return (
    <div className="fb-sp-process-row" data-error={tool.isError ? '' : undefined}>
      <DisclosureRow
        icon={icon}
        title={tool.name}
        open={isOpen && hasDetail}
        expandable={hasDetail}
        expandOnRowClick
        previewChevron
        keepContentWhenOpen
        onToggle={() => hasDetail && setOpen((v) => !v)}
        collapsedContent={
          preview || tool.isError ? (
            <>
              {preview && (
                <>
                  <span className="fb-sp-dot-sep" aria-hidden="true" />
                  <span className="fb-sp-row-summary fb-mono" title={preview}>
                    {preview}
                  </span>
                </>
              )}
              {tool.isError && <span className="fb-sp-tool-err-badge">失败</span>}
            </>
          ) : undefined
        }
      >
        {hasDetail && (
          <div className="fb-sp-tool-body">
            {shellCmd ? (
              <TerminalBlock
                command={shellCmd.command}
                cwd={shellCmd.cwd}
                output={unwrapShellToolOutput(tool.result) || tool.errorMessage || undefined}
                exitCode={tool.isError ? 1 : 0}
                runStateDot={false}
                maxLines={14}
                labels={PREVIEW_TERMINAL_LABELS}
              />
            ) : (
              <>
                {tool.arguments.trim() && (
                  <div className="fb-sp-tool-sec">
                    <div className="fb-sp-tool-sec-label">参数</div>
                    <pre className="fb-sp-code-panel fb-mono">
                      {formatPrettyJsonOrText(tool.arguments)}
                    </pre>
                  </div>
                )}
                {(tool.result?.trim() || tool.errorMessage) && (
                  <div className="fb-sp-tool-sec">
                    <div className="fb-sp-tool-sec-label">
                      {tool.isError ? '错误输出' : '返回结果'}
                    </div>
                    <pre
                      className="fb-sp-code-panel fb-mono"
                      data-error={tool.isError ? '' : undefined}
                    >
                      {tool.result?.trim() || tool.errorMessage}
                    </pre>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </DisclosureRow>
    </div>
  )
}

export function TurnProcessGroupBlock({
  block,
  expandAll,
  defaultOpen = false,
}: {
  readonly block: Extract<PreviewTimelineBlock, { kind: 'trajectory' }>
  readonly expandAll: boolean
  readonly defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen || expandAll)

  useEffect(() => {
    setOpen(expandAll || defaultOpen)
  }, [expandAll, defaultOpen])

  const summaryParts = [
    block.toolCount > 0 ? `${block.toolCount} 次工具调用` : null,
    block.reasoningCount > 0 ? `${block.reasoningCount} 段思考` : null,
    block.errorCount > 0 ? `${block.errorCount} 次失败` : null,
  ].filter(Boolean)

  return (
    <div className="fb-sp-process-group" data-open={open ? '' : undefined}>
      <button
        type="button"
        className="fb-sp-turn-process"
        data-open={open ? '' : undefined}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="fb-sp-turn-process-label fb-num">
          执行过程 · {summaryParts.join(' · ')}
        </span>
        <IconChevronDownOutlineRegular size={14} className="fb-sp-turn-process-chevron" />
      </button>
      {open && (
        <div className="fb-sp-process-list">
          {block.items.map((it) =>
            it.kind === 'tool' ? (
              <ToolDisclosureRow key={it.id} item={it} />
            ) : it.reasoning ? (
              <ReasoningDisclosureRow key={it.id} text={it.reasoning} defaultOpen={expandAll} />
            ) : null,
          )}
        </div>
      )}
    </div>
  )
}

export function AssistantMessageBlock({
  item,
  expandAll,
}: {
  readonly item: SessionPreviewItem
  readonly expandAll: boolean
}) {
  return (
    <div className="fb-sp-assistant">
      {item.reasoning && <ReasoningDisclosureRow text={item.reasoning} defaultOpen={expandAll} />}
      {item.text && (
        <div className="fb-sp-markdown">
          <MarkdownText text={item.text} labels={PREVIEW_MARKDOWN_LABELS} variant="body" />
        </div>
      )}
      {item.interrupted && <div className="fb-sp-interrupted">此回复在生成过程中被中断</div>}
    </div>
  )
}
