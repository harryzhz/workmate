import { useEffect, useRef, type ReactNode } from 'react'
import { Button, IconCloseOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives'

export interface ConfigSection<K extends string> {
  readonly key: K
  readonly label: string
  readonly icon?: ReactNode
  readonly count?: number
}

export interface ConfigDialogSubview {
  readonly title: string
  readonly onBack: () => void
  readonly content: ReactNode
}

const ACTIVE_OVERLAY_SELECTOR =
  '[data-menu-popup], [role="menu"], [role="listbox"], .fb-nested-modal'

/**
 * Floating configuration panel shaped like DSH's settings dialog: a section
 * rail on the left, settings rows on the right, and save/cancel at the bottom.
 * Supports an in-place drill-down `subview` inside the same single modal so
 * secondary editors never stack a second backdrop over the parent dialog.
 */
export function ConfigDialog<K extends string>({
  open,
  title,
  titleBadge,
  sections,
  active,
  onSectionChange,
  onClose,
  onSave,
  saving,
  saveLabel,
  error,
  subview,
  children,
}: {
  open: boolean
  title: string
  titleBadge?: ReactNode
  sections: readonly ConfigSection<K>[]
  active: K
  onSectionChange: (key: K) => void
  onClose: () => void
  onSave: () => void
  saving: boolean
  saveLabel?: string
  error?: string
  subview?: ConfigDialogSubview | null
  children: ReactNode
}) {
  const onBackRef = useRef(subview?.onBack)
  onBackRef.current = subview?.onBack
  const hasSubview = Boolean(open && subview)

  // Register a capture-phase Escape listener on window while a subview is active so
  // pressing Escape steps back even when focus fell back to document.body after a trigger
  // button unmounted, without leaking through to DSH Modal's document-level close listener.
  useEffect(() => {
    if (!hasSubview || typeof window === 'undefined') return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.repeat ||
        event.isComposing ||
        event.defaultPrevented ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      ) {
        return
      }
      if (event.target instanceof Element && event.target.closest('[data-fb-escape-local]')) {
        return
      }
      if (typeof document !== 'undefined' && document.querySelector(ACTIVE_OVERLAY_SELECTOR)) {
        return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      onBackRef.current?.()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [hasSubview])

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={subview ? subview.title : title}
      headless
      className="fb-dialog"
    >
      {subview ? (
        subview.content
      ) : (
        <>
          <div className="fb-dialog-header">
            <div className="fb-dialog-header-main">
              <div className="fb-dialog-title" title={title}>
                {title}
              </div>
              {titleBadge}
            </div>
            <button type="button" className="fb-icon-btn" aria-label="关闭" onClick={onClose}>
              <IconCloseOutlineRegular size={14} />
            </button>
          </div>
          <nav className="fb-dialog-nav" aria-label={title}>
            {sections.map((s) => (
              <button
                key={s.key}
                type="button"
                className="fb-nav-cell"
                aria-current={s.key === active ? 'page' : undefined}
                onClick={() => onSectionChange(s.key)}
              >
                {s.icon && <span className="fb-nav-icon">{s.icon}</span>}
                <span>{s.label}</span>
                {s.count !== undefined && <span className="fb-tab-count">{s.count}</span>}
              </button>
            ))}
          </nav>
          <div className="fb-dialog-options">{children}</div>
          <div className="fb-dialog-footer">
            {error ? <span className="fb-dialog-error">{error}</span> : null}
            <Button variant="outline" onClick={onClose}>
              取消
            </Button>
            <Button variant="primary" disabled={saving} onClick={onSave}>
              {saving ? '保存中…' : saveLabel ?? '保存'}
            </Button>
          </div>
        </>
      )}
    </Modal>
  )
}
