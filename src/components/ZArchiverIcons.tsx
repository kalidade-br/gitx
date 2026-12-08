import { FileArchive, FileCode2, FileImage, FileText } from 'lucide-react';
import { extOf, isImageFile, isTextFile } from '../lib/file-utils';

export function ZFolderTile() {
  return (
    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-amber-100 dark:bg-[#2B2310]">
      <svg
        viewBox="0 0 24 24"
        className="h-6 w-6"
        aria-hidden="true"
      >
        <path
          d="M3 6.5A2.5 2.5 0 0 1 5.5 4h4.17a2 2 0 0 1 1.42.59L12.5 6H18.5A2.5 2.5 0 0 1 21 8.5v9A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-11Z"
          fill="#E9BC48"
        />
        <path
          d="M3 9h18v1.2H3z"
          fill="#B68B22"
          opacity="0.45"
        />
      </svg>
    </div>
  );
}

export function ZFileTile({ name }: { name: string }) {
  const ext = extOf(name);
  if (ext === 'zip' || ext === 'rar' || ext === '7z' || ext === 'tar' || ext === 'gz') {
    return (
      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-[#192A1E] dark:text-[#66BB6A]">
        <FileArchive className="h-5 w-5" />
      </div>
    );
  }
  if (isImageFile(name)) {
    return (
      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-sky-100 text-sky-600 dark:bg-[#162430] dark:text-[#64B5F6]">
        <FileImage className="h-5 w-5" />
      </div>
    );
  }
  if (isTextFile(name)) {
    return (
      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700 dark:bg-[#16291D] dark:text-[#4CAF50]">
        <FileCode2 className="h-5 w-5" />
      </div>
    );
  }
  return (
    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-neutral-100 text-neutral-600 dark:bg-[#232323] dark:text-[#9E9E9E]">
      <FileText className="h-5 w-5" />
    </div>
  );
}

export function GitXBrandEmblem() {
  return (
    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#245A28] ring-1 ring-white/20">
      <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden="true">
        <path
          d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7Z"
          fill="#F0C44E"
        />
        <path
          d="M9.5 11.2 14.5 16.2M14.5 11.2 9.5 16.2"
          stroke="#1B431E"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    </div>
  );
}
