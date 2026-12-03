import { useEffect, useRef } from 'react'

interface GuideDialogProps {
  active: boolean
  busy: boolean
  error: string | null
  transcript: string
  userTranscript: string
  onToggleTalk: () => void
  onWhereAmI?: () => void
  whereAmIBusy?: boolean
}

export function GuideDialog({
  active,
  busy,
  error,
  transcript,
  userTranscript,
  onToggleTalk,
  onWhereAmI,
  whereAmIBusy,
}: GuideDialogProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' })
  }, [transcript, userTranscript, error])

  const hasMessages = Boolean(transcript || userTranscript)

  return (
    <div className="guide-dialog">
      <div className="guide-actions">
        {onWhereAmI && (
          <button
            className="guide-whereami"
            type="button"
            onClick={onWhereAmI}
            disabled={whereAmIBusy}
          >
            {whereAmIBusy ? 'Ищу…' : 'Где Я'}
          </button>
        )}
        <button
          className={`guide-talk ${active ? 'guide-talk-active' : ''}`}
          type="button"
          onClick={onToggleTalk}
          disabled={busy}
        >
          {active ? 'Помолчим' : 'Поговорим'}
        </button>
      </div>

      <div className="guide-dialog-messages">
        {!hasMessages && !error && (
          <p className="guide-dialog-empty">
            Выберите объект на карте — Гид сам начнёт рассказ. Или нажмите «Поговорим».
          </p>
        )}

        {userTranscript && (
          <div className="guide-message guide-message-user">
            <span className="guide-message-author">Вы</span>
            <p>{userTranscript}</p>
          </div>
        )}

        {transcript && (
          <div className="guide-message guide-message-guide">
            <span className="guide-message-author">Гид</span>
            <p>{transcript}</p>
          </div>
        )}

        {error && <ErrorBubble text={error} />}

        <div ref={bottomRef} />
      </div>
    </div>
  )
}

function ErrorBubble({ text }: { text: string }) {
  return (
    <div className="guide-message guide-message-error" role="alert">
      <span className="guide-message-error-icon" aria-hidden="true">
        !
      </span>
      <p>{text}</p>
    </div>
  )
}
