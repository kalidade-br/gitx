import { unzipSync, zipSync } from 'fflate';

export const MAX_GH_FILE = 100 * 1024 * 1024;
const API = 'https://api.github.com';
const TOKEN_KEY = 'gitx_gh_session_token';

let memToken = '';

export function getToken(): string {
  if (memToken) return memToken;
  try {
    memToken = sessionStorage.getItem(TOKEN_KEY) || '';
  } catch {
    // ignore
  }
  return memToken;
}

export function setToken(token: string) {
  memToken = token.trim();
  try {
    if (memToken) sessionStorage.setItem(TOKEN_KEY, memToken);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

export function clearToken() {
  memToken = '';
  try {
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

export interface GithubUser {
  login: string;
  avatar_url: string;
  name: string | null;
}

export interface GithubRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  description: string | null;
  default_branch: string;
  html_url: string;
  updated_at: string;
  language: string | null;
  permissions?: { admin: boolean; push: boolean; pull: boolean };
}

export interface GithubEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size?: number;
  sha?: string;
}

export interface TreeBlob {
  path: string;
  sha: string;
  mode: string;
  size?: number;
}

export interface CommitRecord {
  sha: string;
  html_url: string;
  commit: {
    message: string;
    author: { name?: string; date?: string } | null;
  };
}

export interface RepoChange {
  path: string;
  content?: Uint8Array | string;
  sha?: string;
  mode?: string;
  delete?: boolean;
}

const b64EncodeBytes = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
};

export const b64DecodeBytes = (b64: string): Uint8Array => {
  const s = atob(b64.replace(/\s/g, ''));
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
  return a;
};

export const cleanGhPath = (p: string): string | null => {
  const clean = p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
  if (!clean) return '';
  if (clean.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return clean;
};

const encPath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

async function ghReq<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const tok = getToken();
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(init.headers as Record<string, string> | undefined),
  };
  if (tok) headers.Authorization = `Bearer ${tok}`;
  if (init.body && typeof init.body === 'string' && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(API + path, { ...init, headers });
  if (r.status === 204) return null as T;
  const txt = await r.text();
  let json: any = null;
  try {
    json = txt ? JSON.parse(txt) : null;
  } catch {
    json = null;
  }
  if (!r.ok) {
    const msg = json?.message || r.statusText || `HTTP ${r.status}`;
    if (r.status === 401) throw new Error('Token do GitHub inválido ou expirado.');
    throw new Error(msg);
  }
  return json as T;
}

export const me = () => ghReq<GithubUser>('/user');

export async function allRepos(): Promise<GithubRepo[]> {
  const out: GithubRepo[] = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await ghReq<GithubRepo[]>(
      `/user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100&page=${page}`,
    );
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

export async function userPublicRepos(username: string): Promise<GithubRepo[]> {
  const clean = username.trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9_-]{1,39}$/.test(clean)) {
    throw new Error('Usuário GitHub inválido.');
  }
  return ghReq<GithubRepo[]>(`/users/${encodeURIComponent(clean)}/repos?sort=updated&per_page=100`);
}

export const repoInfo = (full: string) => ghReq<GithubRepo>(`/repos/${full}`);

export const branches = (full: string) =>
  ghReq<Array<{ name: string }>>(`/repos/${full}/branches?per_page=100`);

export const createRepo = (name: string, isPrivate: boolean, description: string) =>
  ghReq<GithubRepo>('/user/repos', {
    method: 'POST',
    body: JSON.stringify({ name, private: isPrivate, description, auto_init: true }),
  });

export const forkRepo = (full: string) =>
  ghReq<GithubRepo>(`/repos/${full}/forks`, { method: 'POST' });

export const deleteRepo = (full: string) =>
  ghReq(`/repos/${full}`, { method: 'DELETE' });

export async function listDir(full: string, branch: string, dirPath: string): Promise<GithubEntry[]> {
  try {
    const p = dirPath ? `/${encPath(dirPath)}` : '';
    const d = await ghReq<any>(`/repos/${full}/contents${p}?ref=${encodeURIComponent(branch)}`);
    if (!Array.isArray(d)) return [];
    return d
      .filter((x) => x.type === 'dir' || x.type === 'file')
      .map((x) => ({
        name: String(x.name),
        path: String(x.path),
        type: x.type === 'dir' ? 'dir' : 'file',
        size: typeof x.size === 'number' ? x.size : undefined,
        sha: typeof x.sha === 'string' ? x.sha : undefined,
      }));
  } catch (err) {
    if (err instanceof Error && /empty|not found/i.test(err.message)) return [];
    throw err;
  }
}

export async function repoFiles(full: string, branch: string): Promise<TreeBlob[]> {
  try {
    const ref = await ghReq<{ object: { sha: string } }>(`/repos/${full}/git/ref/heads/${encodeURIComponent(branch)}`);
    const tree = await ghReq<{ tree: Array<{ path: string; type: string; sha: string; mode: string; size?: number }> }>(
      `/repos/${full}/git/trees/${ref.object.sha}?recursive=1`,
    );
    return tree.tree
      .filter((x) => x.type === 'blob')
      .map((x) => ({ path: x.path, sha: x.sha, mode: x.mode, size: x.size }));
  } catch {
    return [];
  }
}

export const filesUnder = (tree: TreeBlob[], target: string): TreeBlob[] =>
  tree.filter((e) => e.path === target || e.path.startsWith(target + '/'));

export async function rawFile(full: string, branch: string, filePath: string): Promise<Uint8Array> {
  const res = await ghReq<{ content?: string; sha: string; encoding?: string }>(
    `/repos/${full}/contents/${encPath(filePath)}?ref=${encodeURIComponent(branch)}`,
  );
  if (res.content) return b64DecodeBytes(res.content);
  const blob = await ghReq<{ content: string }>(`/repos/${full}/git/blobs/${res.sha}`);
  return b64DecodeBytes(blob.content);
}

export async function commitChanges(
  full: string,
  branch: string,
  message: string,
  changes: RepoChange[],
  onProgress?: (done: number, total: number) => void,
): Promise<string> {
  let baseCommitSha: string | null = null;
  let baseTreeSha: string | null = null;
  try {
    const ref = await ghReq<{ object: { sha: string } }>(
      `/repos/${full}/git/ref/heads/${encodeURIComponent(branch)}`,
    );
    baseCommitSha = ref.object.sha;
    const commitObj = await ghReq<{ tree: { sha: string } }>(`/repos/${full}/git/commits/${baseCommitSha}`);
    baseTreeSha = commitObj.tree.sha;
  } catch {
    // Empty repository — fallback to contents API for single file or initial commit
  }

  if (!baseCommitSha) {
    // Bootstrap empty repo using Contents API for first file, then continue if more
    const creates = changes.filter((c) => !c.delete);
    if (!creates.length) throw new Error('Repositório vazio.');
    const first = creates[0]!;
    const bytes = typeof first.content === 'string' ? new TextEncoder().encode(first.content) : (first.content ?? new Uint8Array());
    const initRes = await ghReq<{ commit: { sha: string } }>(`/repos/${full}/contents/${encPath(first.path)}`, {
      method: 'PUT',
      body: JSON.stringify({
        message: creates.length === 1 ? message : `Init ${first.path}`,
        content: b64EncodeBytes(bytes),
        branch,
      }),
    });
    if (creates.length === 1) return initRes.commit.sha;
    return commitChanges(full, branch, message, creates.slice(1), onProgress);
  }

  const total = changes.length;
  let done = 0;
  const treeItems: Array<{ path: string; mode: string; type: string; sha: string | null }> = [];

  for (const ch of changes) {
    if (ch.delete) {
      treeItems.push({ path: ch.path, mode: '100644', type: 'blob', sha: null });
    } else if (ch.sha) {
      treeItems.push({ path: ch.path, mode: ch.mode || '100644', type: 'blob', sha: ch.sha });
    } else {
      const bytes =
        typeof ch.content === 'string' ? new TextEncoder().encode(ch.content) : (ch.content ?? new Uint8Array());
      const blob = await ghReq<{ sha: string }>(`/repos/${full}/git/blobs`, {
        method: 'POST',
        body: JSON.stringify({ content: b64EncodeBytes(bytes), encoding: 'base64' }),
      });
      treeItems.push({ path: ch.path, mode: ch.mode || '100644', type: 'blob', sha: blob.sha });
    }
    done++;
    onProgress?.(done, total);
  }

  const newTree = await ghReq<{ sha: string }>(`/repos/${full}/git/trees`, {
    method: 'POST',
    body: JSON.stringify({ base_tree: baseTreeSha, tree: treeItems }),
  });

  const newCommit = await ghReq<{ sha: string }>(`/repos/${full}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message,
      tree: newTree.sha,
      parents: [baseCommitSha],
    }),
  });

  await ghReq(`/repos/${full}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: newCommit.sha }),
  });

  return newCommit.sha;
}

export const commitHistory = (full: string, branch: string, page = 1) =>
  ghReq<CommitRecord[]>(`/repos/${full}/commits?sha=${encodeURIComponent(branch)}&per_page=30&page=${page}`);

export async function restoreCommit(full: string, branch: string, targetSha: string): Promise<string> {
  const ref = await ghReq<{ object: { sha: string } }>(
    `/repos/${full}/git/ref/heads/${encodeURIComponent(branch)}`,
  );
  const targetCommit = await ghReq<{ tree: { sha: string } }>(`/repos/${full}/git/commits/${targetSha}`);
  const restored = await ghReq<{ sha: string }>(`/repos/${full}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({
      message: `Restaura estado do commit ${targetSha.slice(0, 7)}`,
      tree: targetCommit.tree.sha,
      parents: [ref.object.sha],
    }),
  });
  await ghReq(`/repos/${full}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    body: JSON.stringify({ sha: restored.sha }),
  });
  return restored.sha;
}

export async function downloadRepoZipBytes(full: string, branch: string): Promise<Uint8Array> {
  const tok = getToken();
  const res = await fetch(
    `/api/github/zipball?repo=${encodeURIComponent(full)}&branch=${encodeURIComponent(branch)}`,
    {
      headers: tok ? { Authorization: `Bearer ${tok}` } : {},
    },
  );
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || 'Não foi possível baixar o ZIP do repositório.');
  }
  return new Uint8Array(await res.arrayBuffer());
}

export function extractZipEntries(
  data: Uint8Array,
  stripSingleRoot = true,
): Array<{ path: string; bytes: Uint8Array }> {
  const files = unzipSync(data);
  let items = Object.entries(files)
    .filter(([n]) => !n.endsWith('/') && !n.includes('__MACOSX/') && !/(^|\/)(\.DS_Store|Thumbs\.db)$/.test(n))
    .map(([n, bytes]) => ({ path: n.replace(/\\/g, '/').replace(/^\/+/, ''), bytes }));
  if (stripSingleRoot && items.length) {
    const first = items[0]!.path.split('/')[0] ?? '';
    if (first && items.every((i) => i.path.includes('/') && i.path.split('/')[0] === first)) {
      items = items.map((i) => ({ ...i, path: i.path.slice(first.length + 1) }));
    }
  }
  return items.filter((i) => cleanGhPath(i.path));
}

export function packZipEntries(files: Array<{ path: string; bytes: Uint8Array }>): Uint8Array {
  const record: Record<string, Uint8Array> = {};
  for (const f of files) {
    const clean = f.path.replace(/^\/+/, '');
    if (clean) record[clean] = f.bytes;
  }
  return zipSync(record);
}

export function parseGithubRepoRef(input: string): string | null {
  const trimmed = input.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const m = trimmed.match(/(?:github\.com\/|^)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/);
  return m ? m[1]! : null;
}

export const RESERVED_SITE_SLUGS = new Set([
  'api', 'ws', 'hosted', 'pages', 'src', 'assets', 'node_modules', 'favicon.ico', 'robots.txt',
]);

export function isValidSiteSlug(raw: string): boolean {
  if (!raw || raw.length < 2 || raw.length > 80) return false;
  if (raw.includes('..') || RESERVED_SITE_SLUGS.has(raw.toLowerCase())) return false;
  return /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(raw);
}

export function normalizeSiteSlug(raw: string): string {
  const s = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9.-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 80);
  if (!isValidSiteSlug(s)) {
    throw new Error('Use apenas letras, números, pontos (.) e traços (-) com 2 a 80 caracteres.');
  }
  return s;
}
