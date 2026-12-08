const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'html', 'htm', 'css', 'scss', 'less', 'js', 'mjs', 'cjs',
  'jsx', 'ts', 'tsx', 'json', 'yml', 'yaml', 'toml', 'xml', 'svg', 'env', 'gitignore',
  'sh', 'py', 'rb', 'php', 'sql', 'csv', 'ini', 'conf', 'vue', 'svelte', 'astro',
]);

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'avif']);

export const dirOf = (p: string): string => {
  const clean = p === '/' ? '/' : p.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx <= 0 ? '/' : clean.slice(0, idx);
};

export const baseOf = (p: string): string => {
  if (p === '/') return '/';
  const idx = p.lastIndexOf('/');
  return idx === -1 ? p : p.slice(idx + 1);
};

export const joinPath = (dir: string, name: string): string =>
  (dir === '/' ? '' : dir.replace(/\/+$/, '')) + '/' + name.replace(/^\/+/, '');

export const extOf = (name: string): string => {
  const b = baseOf(name);
  const idx = b.lastIndexOf('.');
  return idx > 0 ? b.slice(idx + 1).toLowerCase() : '';
};

export const isTextFile = (name: string): boolean => {
  const e = extOf(name);
  const b = baseOf(name).toLowerCase();
  return TEXT_EXTS.has(e) || b === 'dockerfile' || b === 'license' || b === 'readme' || !b.includes('.');
};

export const isImageFile = (name: string): boolean => IMAGE_EXTS.has(extOf(name));

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${idx === 0 ? val : val.toFixed(1)} ${units[idx]}`;
}

export function formatDateTime(input: unknown): string {
  if (!input) return '—';
  try {
    let d: Date;
    if (typeof input === 'object' && input !== null && 'toDate' in input && typeof (input as any).toDate === 'function') {
      d = (input as any).toDate();
    } else {
      d = new Date(String(input));
    }
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '—';
  }
}

export function formatDateShort(input: unknown): string {
  if (!input) return '—';
  try {
    let d: Date;
    if (typeof input === 'object' && input !== null && 'toDate' in input && typeof (input as any).toDate === 'function') {
      d = (input as any).toDate();
    } else {
      d = new Date(String(input));
    }
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
  } catch {
    return '—';
  }
}

export async function readBrowserFileContent(file: File): Promise<string> {
  if (isTextFile(file.name) && file.size <= 940000) {
    return await file.text();
  }
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Falha ao ler arquivo'));
    reader.readAsDataURL(file);
  });
}

export function bytesToContentString(name: string, bytes: Uint8Array): string {
  if (isTextFile(name)) {
    return new TextDecoder().decode(bytes);
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  const mime = isImageFile(name) ? `image/${extOf(name) === 'svg' ? 'svg+xml' : extOf(name)}` : 'application/octet-stream';
  return `data:${mime};base64,${btoa(bin)}`;
}

export function contentStringToBytes(content: string): Uint8Array {
  if (content.startsWith('data:')) {
    const comma = content.indexOf(',');
    if (comma !== -1) {
      const head = content.slice(0, comma);
      const body = content.slice(comma + 1);
      if (head.includes(';base64')) {
        const bin = atob(body);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
      return new TextEncoder().encode(decodeURIComponent(body));
    }
  }
  return new TextEncoder().encode(content);
}
