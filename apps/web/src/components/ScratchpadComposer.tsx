import { Send } from "lucide-react";
import { useEffect, useRef } from "react";
import type { FormEvent, KeyboardEvent } from "react";

export interface ScratchpadComposerProps {
  variant: "desktop" | "mobile";
  value: string;
  onChange: (value: string) => void;
  onSubmitText: (text: string) => boolean;
  onEmptySubmit?: () => void | Promise<void>;
  disabled?: boolean;
  clipboardPaused?: boolean;
  onPausedBlocked?: () => void;
  remoteDeviceCount?: number;
  keyboardOffset?: number;
}

export function ScratchpadComposer({
  variant,
  value,
  onChange,
  onSubmitText,
  onEmptySubmit,
  disabled = false,
  clipboardPaused = false,
  onPausedBlocked,
  remoteDeviceCount = 0,
  keyboardOffset = 0,
}: ScratchpadComposerProps) {
  const formRef = useRef<HTMLFormElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const submitLockRef = useRef(false);
  const shiftEnterPendingRef = useRef(false);
  const isMobile = variant === "mobile";

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!value) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [value]);

  const requestFormSubmit = () => {
    const form = formRef.current;
    if (!form) return;
    if (typeof form.requestSubmit === "function") {
      form.requestSubmit();
    } else {
      form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitLockRef.current) return;
    submitLockRef.current = true;
    window.setTimeout(() => {
      submitLockRef.current = false;
    }, 150);

    if (clipboardPaused) {
      onPausedBlocked?.();
      return;
    }

    if (disabled) return;

    const liveText = textareaRef.current?.value ?? value;
    if (liveText.trim()) {
      if (textareaRef.current) {
        textareaRef.current.value = "";
        textareaRef.current.style.height = "";
      }
      onChange("");
      onSubmitText(liveText);
      return;
    }

    if (onEmptySubmit) {
      void onEmptySubmit();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const isEnter = event.key === "Enter" || event.keyCode === 13;
    if (!isEnter) {
      shiftEnterPendingRef.current = false;
      return;
    }

    if (event.shiftKey) {
      shiftEnterPendingRef.current = true;
      window.setTimeout(() => {
        shiftEnterPendingRef.current = false;
      }, 0);
      return;
    }

    if (event.nativeEvent.isComposing) {
      return;
    }

    event.preventDefault();
    requestFormSubmit();
  };

  const handleBeforeInput = (event: FormEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent as InputEvent;
    const inputType = native.inputType;
    const isLineBreak =
      inputType === "insertLineBreak" ||
      inputType === "insertParagraph" ||
      (inputType === "insertText" && native.data === "\n");

    if (!isLineBreak) return;

    if (shiftEnterPendingRef.current) {
      shiftEnterPendingRef.current = false;
      return;
    }

    event.preventDefault();
    requestFormSubmit();
  };

  const inputId = isMobile ? "mobile-clip-input" : "desktop-clip-input";
  const inputName = isMobile ? "mobileClipText" : "clipText";

  return (
    <form
      ref={formRef}
      onSubmit={handleSubmit}
      className={
        isMobile
          ? `${
              keyboardOffset > 0 ? "fixed inset-x-0 z-30" : "shrink-0"
            } border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2 lg:hidden`
          : "hidden items-end gap-2 lg:flex"
      }
      style={
        isMobile && keyboardOffset > 0
          ? { bottom: `${keyboardOffset}px` }
          : undefined
      }
    >
      {isMobile && remoteDeviceCount === 0 ? (
        <p className="mb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
          0 devices · Tap + to pair
        </p>
      ) : null}

      <div className={isMobile ? "flex items-end gap-2" : "contents"}>
        <label htmlFor={inputId} className="sr-only">
          {isMobile
            ? "Paste text, URL, or code"
            : "Send text, URL, or code to room devices"}
        </label>
        <textarea
          ref={textareaRef}
          id={inputId}
          name={inputName}
          rows={1}
          enterKeyHint="send"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onBeforeInput={handleBeforeInput}
          placeholder="Paste text, URL, or code…"
          className={
            isMobile
              ? "kd-focus-ring min-h-11 max-h-28 min-w-0 flex-1 resize-none overflow-y-auto rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-[9px] text-base leading-6 text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
              : "kd-focus-ring min-h-9 max-h-28 min-w-0 flex-1 resize-none overflow-y-auto rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-[7px] text-[14px] leading-5 text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
          }
        />
        <button
          type="submit"
          disabled={disabled}
          aria-label={isMobile ? "Send clipboard" : undefined}
          className={
            isMobile
              ? "kd-btn-primary kd-focus-ring inline-flex h-11 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-[8px] px-3 text-[12px] font-semibold kd-transition disabled:cursor-not-allowed disabled:opacity-50"
              : "kd-focus-ring inline-flex h-9 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[12px] font-semibold text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] disabled:cursor-not-allowed disabled:opacity-50"
          }
        >
          <Send className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
          <span>Send</span>
        </button>
      </div>
    </form>
  );
}
