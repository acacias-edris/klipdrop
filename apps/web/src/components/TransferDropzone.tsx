import { Upload } from "lucide-react";
import { useRef, useState } from "react";
import type { ChangeEvent, DragEvent } from "react";

export interface TransferDropzoneProps {
  targetDeviceName: string;
  disabled?: boolean;
  isAndroid?: boolean;
  onFilesSelected: (files: File[]) => void;
  onPickFiles?: () => void;
}

export function TransferDropzone({
  targetDeviceName,
  disabled = false,
  isAndroid = false,
  onFilesSelected,
  onPickFiles,
}: TransferDropzoneProps) {
  const [isDragging, setIsDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const tapLabel = disabled
    ? "Pair a device, then tap to pick files"
    : `Tap to pick files to send to ${targetDeviceName}`;
  const dropLabel = disabled
    ? "Pair a device, then drop files here"
    : `Drop files or folders to send to ${targetDeviceName}`;

  const handleDragOver = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (!disabled && !isDragging) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setIsDragging(false);
    const files = Array.from(event.dataTransfer.files);
    if (!disabled && files.length > 0) {
      onFilesSelected(files);
    }
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    // Reset input value AFTER copying File[] so re-selecting the same file works cleanly
    event.target.value = "";
    if (files.length > 0) {
      onFilesSelected(files);
    }
  };

  return (
    <div className="select-none">
      <input
        ref={inputRef}
        type="file"
        multiple
        onChange={handleInputChange}
        className="hidden"
        aria-label="Select files to transfer"
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (onPickFiles) {
            onPickFiles();
          } else {
            inputRef.current?.click();
          }
        }}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`kd-focus-ring flex w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-[12px] border border-dashed bg-[var(--bg-surface)] p-5 text-center kd-transition disabled:cursor-not-allowed disabled:opacity-50 ${
          isDragging ? "kd-dropzone-active" : "hover:border-[var(--border-strong)]"
        }`}
        style={{
          borderColor: isDragging
            ? "var(--border-strong)"
            : "var(--border-subtle)",
          backgroundColor: isDragging
            ? "color-mix(in srgb, var(--accent-primary) 8%, var(--bg-surface))"
            : "var(--bg-surface)",
        }}
      >
        <span className="flex h-9 w-9 items-center justify-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
          <Upload
            className="h-4 w-4 text-[var(--accent-primary)]"
            strokeWidth={1.75}
            aria-hidden="true"
          />
        </span>
        <span>
          <span className="block text-[14px] font-medium text-[var(--text-primary)]">
            {isAndroid ? (
              tapLabel
            ) : (
              <>
                <span className="lg:hidden">{tapLabel}</span>
                <span className="hidden lg:inline">{dropLabel}</span>
              </>
            )}
          </span>
          <span className="block text-[12px] text-[var(--text-secondary)]">
            Direct P2P stream · 64&nbsp;KiB chunks · SHA-256 deduplication
          </span>
        </span>
      </button>
    </div>
  );
}
