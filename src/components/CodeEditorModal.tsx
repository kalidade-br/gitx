import { useEffect, useState } from 'react';
import { X, Save, Play, GitCommitHorizontal } from 'lucide-react';
import { formatBytes } from '../lib/file-utils';

interface CodeEditorModalProps {
  filePath: string;
  initialContent: string;
  mode: 'arquivos' | 'github';
  canWrite?: boolean;
  saving?: boolean;
  onClose: () => void;
  onSave: (newContent: string, commitMessage?: string) => Promise<void>;
  onRunPreview?: (newContent: string) => Promise<void>;
}

export function CodeEditorModal({
  filePath,
  initialContent,
  mode,
  canWrite = true,
  saving = false,
  onClose,
  onSave,
  onRunPreview,
}: CodeEditorModalProps) {
  const [content, setContent] = useState(initialContent);
  const [commitMsg, setCommitMsg] = useState(`Atualiza ${filePath.split('/').pop() || filePath}`);
  const [error, setError] = useState('');

  const dirty = content !== initialContent;
  const lineCount = content.split('\n').length;
  const byteSize = new Blob([content]).size;

  const handleSave = async () => {
    if (!canWrite || saving) return;
    setError('');
    try {
      await onSave(content, mode === 'github' ? commitMsg.trim() || `Update ${filePath}` : undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao salvar alterações.');
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleSave();
      }
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-white text-neutral-900 dark:bg-[#141414] dark:text-[#ECECEC]">
      <header className="flex shrink-0 items-center justify-between gap-2 bg-[#388E3C] px-3 py-2 text-white sm:gap-4 sm:px-4 sm:py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar editor"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20"
          >
            <X className="h-4 w-4" />
          </button>
          <div className="min-w-0 flex-1">
            <h2 className="truncate font-mono text-xs font-semibold text-white sm:text-sm">{filePath}</h2>
            <p className="flex flex-wrap items-center gap-x-2 text-[11px] text-white/80 tabular-nums sm:text-xs">
              <span>{lineCount} linhas</span>
              <span aria-hidden="true">·</span>
              <span>{formatBytes(byteSize)}</span>
              {dirty && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-amber-200">Não salvo</span>
                </>
              )}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {mode === 'arquivos' && onRunPreview && (
            <button
              type="button"
              disabled={saving}
              onClick={() => void onRunPreview(content)}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-white/15 px-2.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-white/25 disabled:opacity-50 sm:gap-1.5 sm:px-3.5"
            >
              <Play className="h-3.5 w-3.5 shrink-0" />
              Executar
            </button>
          )}
          {canWrite && (
            <button
              type="button"
              disabled={saving || (!dirty && mode === 'arquivos')}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-lg bg-[#1B5E20] px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#144A18] disabled:opacity-50 sm:gap-1.5 sm:px-4"
            >
              {mode === 'github' ? (
                <GitCommitHorizontal className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <Save className="h-3.5 w-3.5 shrink-0" />
              )}
              {saving ? 'Salvando...' : mode === 'github' ? 'Commitar' : 'Salvar'}
            </button>
          )}
        </div>
      </header>

      {mode === 'github' && canWrite && (
        <div className="flex shrink-0 items-center gap-3 border-b border-neutral-200 bg-neutral-100 px-4 py-2 dark:border-[#2C2C2C] dark:bg-[#222222]">
          <label htmlFor="commit-msg-input" className="shrink-0 text-xs font-medium text-neutral-500 dark:text-[#9E9E9E]">
            Commit:
          </label>
          <input
            id="commit-msg-input"
            value={commitMsg}
            onChange={(e) => setCommitMsg(e.target.value)}
            placeholder="Mensagem do commit"
            className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-3 py-1.5 text-xs text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#161616] dark:text-[#ECECEC]"
          />
        </div>
      )}

      {error && (
        <div role="alert" className="shrink-0 border-b border-red-900/60 bg-red-950/60 px-4 py-2 text-xs text-red-300">
          {error}
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          aria-hidden="true"
          className="hidden w-12 shrink-0 select-none overflow-hidden border-r border-neutral-200 bg-neutral-50 py-4 pr-2 text-right font-mono text-xs leading-6 text-neutral-400 sm:block dark:border-[#242424] dark:bg-[#1A1A1A] dark:text-[#6E6E6E]"
        >
          {Array.from({ length: Math.min(lineCount, 500) }, (_, i) => (
            <div key={i}>{i + 1}</div>
          ))}
        </div>
        <textarea
          value={content}
          onChange={(e) => setContent(e.target.value)}
          readOnly={!canWrite}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-label={`Editor de código para ${filePath}`}
          className="h-full min-h-0 w-full flex-1 resize-none bg-transparent p-4 font-mono text-sm leading-6 text-neutral-900 outline-none selection:bg-[#388E3C]/30 dark:text-[#ECECEC]"
        />
      </div>
    </div>
  );
}
