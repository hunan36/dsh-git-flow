/**
 * The composer-tool-row entry: owns the session's git status, the branch menu,
 * the three dialog surfaces, and the toast. Everything below it is presentational.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CSSProperties } from 'react'
import { IconWarningOutlineRegular, Toast, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { GitBranchesView, GitFlowStateView, GitMergeMode, GitRemotesView, GitStatusView } from '../contract.ts'
import { DeleteBranchDialog, PushToDialog, RebaseDialog, RenameBranchDialog } from './BranchActionsDialog.tsx'
import { BranchMenu } from './BranchMenu.tsx'
import { CommitDialog, CreateBranchDialog, ForceCheckoutDialog } from './CommitDialog.tsx'
import { FinishFlowDialog, InitDevelopDialog, StartFlowDialog } from './GitFlowDialog.tsx'
import { errorText, GitApiError, gitApi, isSilentError } from './api.ts'
import type { GitFlowKey } from './locales.ts'

/** Props the session-scoped slot delivers to this entry. */
export interface GitFlowChipProps {
  sessionId: string
  t: TranslateNS<'gitFlow'>
}

/** At most one modal surface is open at a time. */
type Dialog =
  | { kind: 'commit' }
  | { kind: 'new' }
  | { kind: 'force'; branch: string }
  | { kind: 'start' }
  | { kind: 'finish' }
  | { kind: 'init-develop'; thenStart?: boolean }
  | { kind: 'rebase'; onto: string }
  | { kind: 'rename'; branch: string }
  | { kind: 'delete'; branch: string }
  | { kind: 'push-to'; branch: string }

/** One queued notification; `seq` keys it so a repeat starts a fresh banner. */
interface Banner {
  seq: number
  text: string
  failed: boolean
}

/**
 * Toast copy for each way a merge can move the current branch. Typed as the
 * full wire union, so a new merge mode is a compile error rather than a blank
 * notification.
 */
const MERGE_DONE: Record<GitMergeMode, GitFlowKey> = {
  'up-to-date': 'merge.upToDate',
  'fast-forward': 'merge.fastForward',
  merge: 'merge.merge',
}

/** Branch chip for the session's workspace; renders nothing outside a repository. */
export function GitFlowChip({ sessionId, t }: GitFlowChipProps) {
  const [status, setStatus] = useState<GitStatusView | undefined>(undefined)
  const [hidden, setHidden] = useState(false)
  const [branches, setBranches] = useState<GitBranchesView | undefined>(undefined)
  const [remotes, setRemotes] = useState<GitRemotesView | undefined>(undefined)
  const [flow, setFlow] = useState<GitFlowStateView | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [dialog, setDialog] = useState<Dialog | undefined>(undefined)
  // Notifications queue instead of replacing each other: a failure stays until
  // the user copies or dismisses it, and the next one waits its turn.
  const [banners, setBanners] = useState<Banner[]>([])
  const nextSeq = useRef(0)

  const notify = useCallback((text: string, failed = false) => {
    nextSeq.current += 1
    setBanners((queue) => [...queue, { seq: nextSeq.current, text, failed }])
  }, [])

  const dismissBanner = useCallback(() => {
    setBanners((queue) => queue.slice(1))
  }, [])

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await gitApi.status(sessionId))
      setHidden(false)
    } catch (error) {
      if (isSilentError(error)) {
        setStatus(undefined)
        setHidden(true)
        return
      }
      setHidden(false)
      notify(errorText(t, error), true)
    }
  }, [sessionId, t, notify])

  // The entry is session-scoped, but a session switch may reuse the component
  // instance, so the id is an explicit dependency rather than a mount assumption.
  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  // Opening the menu is the step before every action here, and files change
  // between the chip's last read and that click (the agent writes during a
  // turn). One fresh status keeps the badge, the commit row's enablement, and
  // the panel that follows in agreement with the repository.
  useEffect(() => {
    if (!open) return
    void loadStatus()
    void (async () => {
      try {
        setBranches(await gitApi.branches(sessionId))
      } catch (error) {
        notify(errorText(t, error), true)
      }
      try {
        setRemotes(await gitApi.remotes(sessionId))
      } catch (error) {
        // Remote-backed actions are an enhancement: a failed read leaves the
        // menu without the push-to entry instead of blocking the popover.
        if (!isSilentError(error)) notify(errorText(t, error), true)
      }
      try {
        setFlow(await gitApi.gitflowState(sessionId))
      } catch (error) {
        // A flow state is an enhancement: a failed read leaves the chip as it was.
        if (!isSilentError(error)) notify(errorText(t, error), true)
      }
    })()
  }, [open, sessionId, t, notify, loadStatus])

  const refresh = useCallback(() => {
    void loadStatus()
    // A flow action moves the branch, so the flow state is stale too.
    void (async () => {
      try {
        setFlow(await gitApi.gitflowState(sessionId))
      } catch {
        // Same reasoning as the open-time read: never let this block the status.
      }
    })()
  }, [loadStatus, sessionId])

  /** Push the current branch's unpushed commits, straight from the menu. */
  const pushCommits = async () => {
    setBusy(true)
    try {
      await gitApi.push({ sessionId })
      notify(t('push.done', { branch: status?.head ?? '' }))
      refresh()
    } catch (error) {
      notify(errorText(t, error), true)
    } finally {
      setBusy(false)
    }
  }

  /** Pull the current branch's unmerged commits, straight from the menu. */
  const pullRemote = async () => {
    setBusy(true)
    try {
      await gitApi.pull({ sessionId })
      notify(t('pull.done', { branch: status?.head ?? '' }))
      refresh()
    } catch (error) {
      notify(errorText(t, error), true)
    } finally {
      setBusy(false)
    }
  }

  /** Merge another branch into the current one, straight from the branch menu. */
  const mergeBranch = async (name: string) => {
    setBusy(true)
    try {
      const result = await gitApi.merge({ sessionId, name })
      notify(t(MERGE_DONE[result.mode], { branch: result.branch, into: result.into, commit: result.commit ?? '' }))
      // The commit tips, ahead/behind counts and flow state all moved with it.
      refresh()
    } catch (error) {
      notify(errorText(t, error), true)
      // A conflict is a deliberate half-finished merge: the worktree now holds
      // the conflict markers, and the chip should show the conflicted files.
      if (error instanceof GitApiError && error.code === 'git/merge-conflict') refresh()
    } finally {
      setBusy(false)
    }
  }

  /** Fetch the remote that tracks a branch, straight from its row menu. */
  const fetchBranch = async (name: string) => {
    setBusy(true)
    try {
      const result = await gitApi.fetch({ sessionId, name })
      notify(t('fetch.done', { branch: name, remote: result.remote }))
      // Remote refs moved, so behind counts and remote-only rows are stale.
      refresh()
    } catch (error) {
      notify(errorText(t, error), true)
    } finally {
      setBusy(false)
    }
  }

  /** Push one local branch to its configured upstream. */
  const pushTracked = async (name: string, upstream: string) => {
    setBusy(true)
    try {
      await gitApi.pushBranch({ sessionId, name })
      notify(t('pushTracked.done', { branch: name, upstream }))
      refresh()
    } catch (error) {
      notify(errorText(t, error), true)
    } finally {
      setBusy(false)
    }
  }

  /** Copy a branch name, reporting whichever way the clipboard went. */
  const copyBranchName = async (name: string) => {
    const copied = await writeClipboard(name)
    notify(copied ? t('menu.contextCopyDone', { branch: name }) : t('menu.contextCopyFail'), !copied)
  }

  /** Copy the repository root from the menu header. */
  const copyRepoPath = async (path: string) => {
    const copied = await writeClipboard(path)
    notify(copied ? t('menu.copyRepoPathDone') : t('menu.contextCopyFail'), !copied)
  }

  const checkout = async (name: string) => {
    if (name === status?.head) return
    setBusy(true)
    try {
      const next = await gitApi.checkout({ sessionId, name })
      setStatus(next)
      notify(t('checkout.done', { branch: next.head }))
    } catch (error) {
      // A refused switch is the one case with a follow-up question instead of a report.
      if (error instanceof GitApiError && error.code === 'git/dirty-worktree') setDialog({ kind: 'force', branch: name })
      else notify(errorText(t, error), true)
    } finally {
      setBusy(false)
    }
  }

  if (hidden || status === undefined) return null

  const banner = banners[0]

  return (
    <>
      <BranchMenu
        t={t}
        status={status}
        branches={branches}
        remotes={remotes}
        busy={busy}
        open={open}
        onOpenChange={setOpen}
        onSelectBranch={(name) => { void checkout(name) }}
        onMergeBranch={(name) => { void mergeBranch(name) }}
        onRebaseBranch={(name) => { setDialog({ kind: 'rebase', onto: name }) }}
        onFetchBranch={(name) => { void fetchBranch(name) }}
        onPushTracked={(name, upstream) => { void pushTracked(name, upstream) }}
        onPushBranchTo={(name) => { setDialog({ kind: 'push-to', branch: name }) }}
        onRenameBranch={(name) => { setDialog({ kind: 'rename', branch: name }) }}
        onDeleteBranch={(name) => { setDialog({ kind: 'delete', branch: name }) }}
        onCopyBranchName={(name) => { void copyBranchName(name) }}
        onCopyRepoPath={(path) => { void copyRepoPath(path) }}
        onNewBranch={() => { setDialog({ kind: 'new' }) }}
        onCommit={() => {
          // The panel lists whatever status it was opened with, and files can
          // change between the chip's last read and this click (another commit,
          // or the agent writing in the background). Re-read first.
          refresh()
          setDialog({ kind: 'commit' })
        }}
        onPush={() => { void pushCommits() }}
        onPull={() => { void pullRemote() }}
        onRefresh={() => {
          setBranches(undefined)
          refresh()
        }}
        flow={flow}
        onStartFlow={() => {
          // The dialog offers to create develop first, but only if the state is current.
          refresh()
          setDialog({ kind: 'start' })
        }}
        onFinishFlow={() => { setDialog({ kind: 'finish' }) }}
      />
      {dialog?.kind === 'commit' && (
        <CommitDialog
          t={t}
          sessionId={sessionId}
          status={status}
          notify={notify}
          refresh={refresh}
          onClose={() => { setDialog(undefined) }}
        />
      )}
      {dialog?.kind === 'new' && (
        <CreateBranchDialog
          t={t}
          sessionId={sessionId}
          status={status}
          notify={notify}
          refresh={refresh}
          onClose={() => { setDialog(undefined) }}
        />
      )}
      {dialog?.kind === 'force' && (
        <ForceCheckoutDialog
          t={t}
          sessionId={sessionId}
          branch={dialog.branch}
          notify={notify}
          refresh={refresh}
          onClose={() => { setDialog(undefined) }}
        />
      )}
      {dialog?.kind === 'start' && flow !== undefined && (
        <StartFlowDialog
          t={t}
          sessionId={sessionId}
          state={flow}
          status={status}
          notify={notify}
          refresh={refresh}
          onClose={() => { setDialog(undefined) }}
          // A start refused for a missing develop reopens as the guided creation.
          onNeedDevelop={() => { setDialog({ kind: 'init-develop', thenStart: true }) }}
        />
      )}
      {dialog?.kind === 'finish' && flow !== undefined && (
        <FinishFlowDialog
          t={t}
          sessionId={sessionId}
          state={flow}
          status={status}
          notify={notify}
          refresh={refresh}
          onClose={() => { setDialog(undefined) }}
        />
      )}
      {dialog?.kind === 'init-develop' && flow !== undefined && (
        <InitDevelopDialog
          t={t}
          sessionId={sessionId}
          state={flow}
          status={status}
          notify={notify}
          refresh={refresh}
          onClose={() => { setDialog(undefined) }}
          onDone={() => { if (dialog.thenStart === true) setDialog({ kind: 'start' }) }}
        />
      )}
      {dialog?.kind === 'rebase' && (
        <RebaseDialog
          t={t}
          sessionId={sessionId}
          head={status.head}
          onto={dialog.onto}
          notify={notify}
          refresh={refresh}
          onClose={() => { setDialog(undefined) }}
        />
      )}
      {dialog?.kind === 'rename' && (
        <RenameBranchDialog
          t={t}
          sessionId={sessionId}
          branch={dialog.branch}
          notify={notify}
          refresh={refresh}
          onClose={() => { setDialog(undefined) }}
        />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteBranchDialog
          t={t}
          sessionId={sessionId}
          branch={dialog.branch}
          notify={notify}
          refresh={refresh}
          onClose={() => { setDialog(undefined) }}
        />
      )}
      {dialog?.kind === 'push-to' && (
        <PushToDialog
          t={t}
          sessionId={sessionId}
          branch={dialog.branch}
          remotes={remotes}
          notify={notify}
          refresh={refresh}
          onClose={() => { setDialog(undefined) }}
        />
      )}
      {banner !== undefined && (banner.failed ? (
        <ErrorBanner key={banner.seq} t={t} text={banner.text} onDismiss={dismissBanner} />
      ) : (
        <Toast key={banner.seq} text={banner.text} onDone={dismissBanner} />
      ))}
    </>
  )
}

/**
 * A failure stays on screen until the user copies or dismisses it; unlike the
 * success toast it never fades, so a long git error can be read and copied.
 */
function ErrorBanner({ t, text, onDismiss }: { t: TranslateNS<'gitFlow'>; text: string; onDismiss: () => void }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copy = async () => {
    setCopyState(await writeClipboard(text) ? 'copied' : 'failed')
  }
  return createPortal(
    <div role="alert" style={errorBannerStyle}>
      <span style={errorIconStyle}><IconWarningOutlineRegular size={16} /></span>
      <div style={errorTextStyle}>{text}</div>
      <div style={errorActionsStyle}>
        <button
          type="button"
          className="dsh-git-flow-error-action"
          style={errorActionStyle}
          onClick={() => { void copy() }}
        >
          {t(copyState === 'copied' ? 'error.copied' : copyState === 'failed' ? 'error.copyFail' : 'error.copy')}
        </button>
        <button
          type="button"
          className="dsh-git-flow-error-action"
          style={errorActionStyle}
          onClick={onDismiss}
        >
          {t('error.close')}
        </button>
      </div>
    </div>,
    document.body,
  )
}

/**
 * Mirrors the Toast primitive's frame and tokens, but the body scrolls, the
 * text is selectable monospace, and it never times out.
 */
const errorBannerStyle: CSSProperties = {
  position: 'fixed',
  top: 40,
  left: '50%',
  transform: 'translateX(-50%)',
  zIndex: 1100,
  display: 'flex',
  alignItems: 'flex-start',
  gap: 10,
  width: 'max-content',
  maxWidth: 'min(640px, calc(100vw - 48px))',
  padding: '12px 16px',
  borderRadius: 'var(--dsw-radius-lg, 12px)',
  background: 'var(--dsw-alias-toast-bg)',
  color: 'var(--dsw-alias-toast-label)',
  boxShadow: 'var(--dsw-shadow-lv3)',
}
const errorIconStyle: CSSProperties = {
  display: 'grid',
  placeItems: 'center',
  flex: 'none',
  paddingTop: 3,
  color: 'var(--dsw-alias-state-warn-label)',
}
const errorTextStyle: CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
  maxHeight: '40vh',
  overflowY: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  fontFamily: 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
  fontSize: 12.5,
  lineHeight: '20px',
  userSelect: 'text',
  cursor: 'text',
}
const errorActionsStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  flex: 'none',
  gap: 2,
}
const errorActionStyle: CSSProperties = {
  padding: '2px 4px',
  border: 'none',
  background: 'none',
  color: 'var(--dsw-static-deepseek-400)',
  font: 'inherit',
  fontSize: 13,
  lineHeight: '20px',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
}
