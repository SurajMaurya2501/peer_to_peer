import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Download,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type { FileTransferItem } from '../types/p2p';
import { formatBytes, formatSpeed } from '../utils/format';

interface TransferListProps {
  transfers: FileTransferItem[];
  onCancel: (id: string) => void;
  onClearHistory: () => void;
}

export function TransferList({ transfers, onCancel, onClearHistory }: TransferListProps) {
  const hasClearable = transfers.some(
    (t) => t.status !== 'transferring' && t.status !== 'queued'
  );

  return (
    <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 shadow-lg shadow-black/20 backdrop-blur-sm">
      <div className="mb-4 flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
            File Transfers
          </h2>
          <p className="text-xs text-slate-500">
            {transfers.length === 0
              ? 'No transfers yet'
              : `${transfers.length} transfer${transfers.length === 1 ? '' : 's'}`}
          </p>
        </div>

        {hasClearable && (
          <button
            type="button"
            onClick={onClearHistory}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:border-slate-600 hover:bg-slate-800"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear Finished
          </button>
        )}
      </div>

      {transfers.length === 0 ? (
        <div className="rounded-xl border border-slate-800/80 bg-slate-950/50 py-10 text-center text-sm text-slate-500">
          Sent and received files will appear here with live progress.
        </div>
      ) : (
        <ul className="space-y-3">
          {transfers.map((item) => {
            const isSending = item.direction === 'sending';
            const isActive = item.status === 'transferring' || item.status === 'queued';

            return (
              <li
                key={item.id}
                className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 transition hover:border-slate-700/80"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <div
                      className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border ${
                        isSending
                          ? 'border-indigo-500/30 bg-indigo-500/10 text-indigo-300'
                          : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                      }`}
                    >
                      {isSending ? (
                        <ArrowUpRight className="h-4 w-4" />
                      ) : (
                        <ArrowDownLeft className="h-4 w-4" />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-slate-100" title={item.name}>
                        {item.name}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400">
                        <span>
                          {formatBytes(item.transferredBytes)} / {formatBytes(item.size)}
                        </span>
                        {item.status === 'transferring' && (
                          <span className="font-mono text-indigo-300">
                            {formatSpeed(item.speedBytesPerSec)}
                          </span>
                        )}
                        {item.status === 'completed' && item.speedBytesPerSec > 0 && (
                          <span className="text-slate-500">
                            Avg {formatSpeed(item.speedBytesPerSec)}
                          </span>
                        )}
                        {item.errorMessage && (
                          <span className="text-rose-400">{item.errorMessage}</span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Status + Actions */}
                  <div className="flex items-center gap-2">
                    {item.status === 'queued' && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-slate-800 px-2.5 py-1 text-xs text-slate-300">
                        <Clock className="h-3.5 w-3.5" />
                        Queued
                      </span>
                    )}

                    {item.status === 'transferring' && (
                      <span className="font-mono text-xs font-semibold text-indigo-300">
                        {item.progress}%
                      </span>
                    )}

                    {item.status === 'completed' && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {isSending ? 'Sent' : 'Downloaded'}
                      </span>
                    )}

                    {item.status === 'interrupted' && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-300">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        Interrupted
                      </span>
                    )}

                    {(item.status === 'cancelled' || item.status === 'error') && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-300">
                        <XCircle className="h-3.5 w-3.5" />
                        {item.status === 'cancelled' ? 'Cancelled' : 'Failed'}
                      </span>
                    )}

                    {isSending && isActive && (
                      <button
                        type="button"
                        onClick={() => onCancel(item.id)}
                        className="rounded-lg border border-slate-700 p-1.5 text-slate-400 transition hover:border-rose-500/50 hover:bg-rose-500/10 hover:text-rose-300"
                        title="Cancel transfer"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}

                    {!isSending && item.status === 'completed' && item.downloadUrl && (
                      <a
                        href={item.downloadUrl}
                        download={item.name}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:border-indigo-500/50 hover:bg-slate-700"
                        title="Save file again"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">Save</span>
                      </a>
                    )}
                  </div>
                </div>

                {/* Progress Bar */}
                <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full rounded-full transition-all duration-150 ${
                      item.status === 'completed'
                        ? 'bg-emerald-500'
                        : item.status === 'interrupted'
                          ? 'bg-amber-500'
                          : item.status === 'cancelled' || item.status === 'error'
                            ? 'bg-rose-500'
                            : isSending
                              ? 'bg-indigo-500'
                              : 'bg-sky-500'
                    }`}
                    style={{ width: `${item.progress}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
