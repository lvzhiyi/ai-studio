import { useRef, type ReactNode } from 'react';

export function FilePickerButton({
  accept,
  multiple,
  disabled,
  disabledReason,
  className = 'btn small',
  children,
  onFile,
  onFiles,
}: {
  accept: string;
  multiple?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  className?: string;
  children: ReactNode;
  onFile?: (file: File) => void;
  onFiles?: (files: File[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={disabled}
        title={disabled ? disabledReason : undefined}
        onClick={() => inputRef.current?.click()}
      >
        {children}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={multiple}
        hidden
        disabled={disabled}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.currentTarget.value = '';
          if (!files.length) return;
          if (onFiles) onFiles(files);
          else if (onFile) onFile(files[0]);
        }}
      />
    </>
  );
}
