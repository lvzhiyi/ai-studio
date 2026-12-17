import { useRef, type ReactNode } from 'react';

export function FilePickerButton({
  accept,
  disabled,
  disabledReason,
  className = 'btn small',
  children,
  onFile,
}: {
  accept: string;
  disabled?: boolean;
  disabledReason?: string;
  className?: string;
  children: ReactNode;
  onFile: (file: File) => void;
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
        hidden
        disabled={disabled}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.currentTarget.value = '';
          if (file) onFile(file);
        }}
      />
    </>
  );
}
