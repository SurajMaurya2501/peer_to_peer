import { useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { FileUp, Lock } from 'lucide-react';

interface FileDropZoneProps {
  disabled: boolean;
  onFilesSelected: (files: FileList | File[]) => void;
}

export function FileDropZone({ disabled, onFilesSelected }: FileDropZoneProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const handleInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onFilesSelected(e.target.files);
      e.target.value = '';
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!disabled) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (disabled) return;
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onFilesSelected(e.dataTransfer.files);
    }
  };

  return (
    <section
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative rounded-2xl border-2 border-dashed p-6 text-center transition sm:p-10 ${
        disabled
          ? 'border-slate-800 bg-slate-900/40 opacity-70'
          : isDragging
            ? 'border-indigo-400 bg-indigo-500/10'
            : 'border-slate-700/80 bg-slate-900/60 hover:border-indigo-500/60 hover:bg-slate-900/80'
      }`}
    >
      <input
        ref={inputRef}
        id="p2p-file-input"
        type="file"
        multiple
        disabled={disabled}
        onChange={handleInputChange}
        className="sr-only"
      />

      <div className="mx-auto flex max-w-md flex-col items-center">
        <div
          className={`mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border ${
            disabled
              ? 'border-slate-800 bg-slate-900 text-slate-500'
              : 'border-indigo-500/30 bg-indigo-500/15 text-indigo-300'
          }`}
        >
          {disabled ? <Lock className="h-6 w-6" /> : <FileUp className="h-6 w-6" />}
        </div>

        <h3 className="text-base font-semibold text-slate-100 sm:text-lg">
          {disabled ? 'Connect to a peer to send files' : 'Drop files here or choose from device'}
        </h3>

        <p className="mt-1.5 text-sm text-slate-400">
          {disabled
            ? 'Files are streamed directly peer-to-peer over an encrypted WebRTC DataChannel—never uploaded to a server.'
            : 'Select one or multiple files. They are sliced into 16 KB chunks using FileReader and downloaded automatically on the receiving end.'}
        </p>

        <label
          htmlFor="p2p-file-input"
          className={`mt-5 inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-sm font-semibold transition ${
            disabled
              ? 'cursor-not-allowed bg-slate-800 text-slate-500'
              : 'cursor-pointer bg-indigo-600 text-white shadow-md shadow-indigo-950/50 hover:bg-indigo-500'
          }`}
        >
          <FileUp className="h-4 w-4" />
          Select Files
        </label>
      </div>
    </section>
  );
}
