import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import firebaseConfig from './firebase-applet-config.json' with { type: 'json' };
import {
  CODE_EXTS,
  buildHtmlEntry,
  cssToJsModule,
  decodeDataUrlOrText,
  detectProject,
  extOf,
  extractBareSpecifiers,
  guessMime,
  normPath,
  rewriteCssAssets,
  transpileModule,
  type HostedFileEntry,
} from './src/lib/hosting-runtime.ts';
import { compileVueSfc } from './src/lib/vue-compiler.ts';
import {
  bundleCanHandleApiPath,
  executeServerlessHandler,
  matchVercelApiRoute,
} from './src/lib/serverless-runtime.ts';

if (!getApps().length) {
  initializeApp({ projectId: firebaseConfig.projectId });
}
const adminAuth = getAuth();

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

interface GithubUpstreamMeta {
  repo: string;
  branch: string;
  sourcePath?: string;
  allPaths?: string[];
}

interface HostedBundle {
  id: string;
  name: string;
  slug?: string;
  ownerId: string;
  updatedAt: number;
  files: Map<string, HostedFileEntry>;
  githubUpstream?: GithubUpstreamMeta;
}

const RESERVED_SLUGS = new Set([
  'api', 'ws', 'hosted', 'pages', 'src', 'assets', 'node_modules', 'favicon.ico', 'robots.txt',
]);

function isValidRootSlug(slug: string): boolean {
  if (!slug || slug.length < 2 || slug.length > 80) return false;
  if (slug.includes('..') || RESERVED_SLUGS.has(slug.toLowerCase())) return false;
  return /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(slug);
}

interface WsClientMeta {
  clientId: string;
  uid: string | null;
  username: string;
  room: string;
  mode: 'arquivos' | 'github';
  connectedAt: number;
}

const HOSTING_DISK_ROOT = '/tmp/gitx_cloud_runtime';
fs.mkdirSync(path.join(HOSTING_DISK_ROOT, 'projects'), { recursive: true });
fs.mkdirSync(path.join(HOSTING_DISK_ROOT, 'pages'), { recursive: true });

const hostedProjects = new Map<string, HostedBundle>();
const hostedPages = new Map<string, HostedBundle>();
const SLUGS_INDEX_FILE = path.join(HOSTING_DISK_ROOT, 'slugs.json');

function loadSlugIndex(): Record<string, string> {
  try {
    if (!fs.existsSync(SLUGS_INDEX_FILE)) return {};
    return JSON.parse(fs.readFileSync(SLUGS_INDEX_FILE, 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}

const slugToProjectId = new Map<string, string>(Object.entries(loadSlugIndex()));

function persistSlugIndex() {
  try {
    fs.writeFileSync(SLUGS_INDEX_FILE, JSON.stringify(Object.fromEntries(slugToProjectId.entries())), 'utf8');
  } catch (err) {
    console.error('Failed to persist slug index:', err);
  }
}

function saveBundleToDisk(kind: 'projects' | 'pages', bundle: HostedBundle) {
  try {
    const file = path.join(HOSTING_DISK_ROOT, kind, `${bundle.id.replace(/[^a-zA-Z0-9_.-]/g, '_')}.json`);
    const compactFiles = Array.from(bundle.files.values()).filter((f) => f.content.length <= 4 * 1024 * 1024);
    const payload = {
      id: bundle.id,
      name: bundle.name,
      slug: bundle.slug,
      ownerId: bundle.ownerId,
      updatedAt: bundle.updatedAt,
      githubUpstream: bundle.githubUpstream,
      files: compactFiles,
    };
    fs.writeFileSync(file, JSON.stringify(payload), 'utf8');
  } catch (err) {
    console.error('Failed to persist bundle snapshot:', err);
  }
}

function loadBundleFromDisk(kind: 'projects' | 'pages', id: string): HostedBundle | null {
  try {
    const file = path.join(HOSTING_DISK_ROOT, kind, `${id.replace(/[^a-zA-Z0-9_.-]/g, '_')}.json`);
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      id: string;
      name: string;
      slug?: string;
      ownerId: string;
      updatedAt: number;
      githubUpstream?: GithubUpstreamMeta;
      files: HostedFileEntry[];
    };
    const files = new Map<string, HostedFileEntry>();
    for (const entry of raw.files) {
      files.set(normPath(entry.path), { ...entry, path: normPath(entry.path) });
    }
    return {
      id: raw.id,
      name: raw.name,
      slug: raw.slug,
      ownerId: raw.ownerId,
      updatedAt: raw.updatedAt,
      githubUpstream: raw.githubUpstream,
      files,
    };
  } catch {
    return null;
  }
}

function getBundle(kind: 'projects' | 'pages', id: string): HostedBundle | null {
  const cache = kind === 'projects' ? hostedProjects : hostedPages;
  let bundle = cache.get(id) ?? null;
  if (!bundle) {
    bundle = loadBundleFromDisk(kind, id);
    if (bundle) cache.set(id, bundle);
  }
  return bundle;
}

function listPublicBundlesSorted(): Array<{ kind: 'projects' | 'pages'; bundle: HostedBundle; slug: string }> {
  const out: Array<{ kind: 'projects' | 'pages'; bundle: HostedBundle; slug: string }> = [];
  const seenPages = new Set<string>();
  try {
    const pageDir = path.join(HOSTING_DISK_ROOT, 'pages');
    if (fs.existsSync(pageDir)) {
      for (const fname of fs.readdirSync(pageDir)) {
        if (!fname.endsWith('.json')) continue;
        const slug = fname.slice(0, -5);
        const b = getBundle('pages', slug);
        if (b) {
          seenPages.add(b.id);
          out.push({ kind: 'pages', bundle: b, slug: b.slug || b.id });
        }
      }
    }
  } catch {
    // Ignore disk scan errors
  }
  for (const [slug, b] of hostedPages) {
    if (!seenPages.has(b.id)) {
      out.push({ kind: 'pages', bundle: b, slug });
    }
  }
  for (const [slug, projectId] of slugToProjectId) {
    const b = getBundle('projects', projectId);
    if (b) out.push({ kind: 'projects', bundle: b, slug });
  }
  out.sort((a, b) => b.bundle.updatedAt - a.bundle.updatedAt);
  return out;
}

async function verifyOptionalToken(authHeader: string | undefined): Promise<{ uid: string; email?: string } | null> {
  if (!authHeader?.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    return { uid: decoded.uid, email: decoded.email };
  } catch {
    return null;
  }
}

function isTextFilename(p: string): boolean {
  const e = extOf(p);
  const textSet = new Set([
    'txt', 'md', 'markdown', 'html', 'htm', 'css', 'scss', 'less', 'js', 'mjs', 'cjs',
    'jsx', 'ts', 'tsx', 'json', 'yml', 'yaml', 'toml', 'xml', 'svg', 'env', 'gitignore',
    'sh', 'py', 'rb', 'php', 'sql', 'csv', 'ini', 'conf', 'vue', 'svelte', 'astro',
  ]);
  const base = p.split('/').pop()?.toLowerCase() ?? '';
  return textSet.has(e) || base === 'dockerfile' || base === 'license' || base === 'readme' || !base.includes('.');
}

async function fetchGithubRawBytes(
  repo: string,
  branch: string,
  ghPath: string,
  ghToken?: string,
): Promise<Buffer | null> {
  const encPath = ghPath.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  if (!encPath) return null;

  if (ghToken) {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/contents/${encPath}?ref=${encodeURIComponent(branch)}`,
      {
        headers: {
          'User-Agent': 'GitX-Cloud-Runtime/1.0',
          Accept: 'application/vnd.github.raw+json',
          Authorization: `Bearer ${ghToken}`,
        },
      },
    );
    if (res.ok) return Buffer.from(await res.arrayBuffer());
  }

  const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${encPath}`;
  const res = await fetch(rawUrl, {
    headers: { 'User-Agent': 'GitX-Cloud-Runtime/1.0' },
  });
  if (!res.ok) return null;
  return Buffer.from(await res.arrayBuffer());
}

const app = express();
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const wsClients = new Map<WebSocket, WsClientMeta>();

function roomPeers(room: string) {
  const list: Array<{ clientId: string; username: string; mode: 'arquivos' | 'github'; connectedAt: number }> = [];
  for (const [, meta] of wsClients) {
    if (meta.room === room) {
      list.push({
        clientId: meta.clientId,
        username: meta.username,
        mode: meta.mode,
        connectedAt: meta.connectedAt,
      });
    }
  }
  return list;
}

function broadcastRoom(room: string, payload: Record<string, unknown>, exclude?: WebSocket) {
  const msg = JSON.stringify(payload);
  for (const [sock, meta] of wsClients) {
    if (sock !== exclude && sock.readyState === WebSocket.OPEN && (meta.room === room || room === '*')) {
      sock.send(msg);
    }
  }
}

wss.on('connection', (ws) => {
  const clientId = randomUUID().slice(0, 8);
  const meta: WsClientMeta = {
    clientId,
    uid: null,
    username: 'Visitante',
    room: 'global',
    mode: 'arquivos',
    connectedAt: Date.now(),
  };
  wsClients.set(ws, meta);

  ws.send(
    JSON.stringify({
      type: 'ws:welcome',
      clientId,
      room: meta.room,
      peers: roomPeers(meta.room),
      cloudProjectId: firebaseConfig.projectId,
    }),
  );
  broadcastRoom(meta.room, { type: 'presence:update', room: meta.room, peers: roomPeers(meta.room) }, ws);

  ws.on('message', async (raw) => {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(String(raw)) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = String(data.type ?? '');
    if (type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', ts: data.ts ?? Date.now(), peersCount: wsClients.size }));
      return;
    }

    if (type === 'auth:identify') {
      const idToken = typeof data.idToken === 'string' ? data.idToken : '';
      if (idToken) {
        try {
          const decoded = await adminAuth.verifyIdToken(idToken);
          meta.uid = decoded.uid;
        } catch {
          // Keep unauthenticated if invalid
        }
      }
      if (typeof data.username === 'string' && data.username.trim()) {
        meta.username = data.username.trim().slice(0, 40);
      }
      broadcastRoom(meta.room, { type: 'presence:update', room: meta.room, peers: roomPeers(meta.room) });
      return;
    }

    if (type === 'room:join') {
      const prevRoom = meta.room;
      const nextRoom = typeof data.room === 'string' && data.room.trim() ? data.room.trim().slice(0, 120) : 'global';
      if (prevRoom !== nextRoom) {
        meta.room = nextRoom;
        broadcastRoom(prevRoom, { type: 'presence:update', room: prevRoom, peers: roomPeers(prevRoom) }, ws);
      }
      ws.send(JSON.stringify({ type: 'presence:update', room: nextRoom, peers: roomPeers(nextRoom) }));
      broadcastRoom(nextRoom, { type: 'presence:update', room: nextRoom, peers: roomPeers(nextRoom) }, ws);
      return;
    }

    if (type === 'mode:switch') {
      const mode = data.mode === 'github' ? 'github' : 'arquivos';
      meta.mode = mode;
      broadcastRoom(meta.room, {
        type: 'presence:update',
        room: meta.room,
        peers: roomPeers(meta.room),
      });
      return;
    }

    if (type === 'file:upsert' || type === 'file:delete' || type === 'project:updated' || type === 'task:progress') {
      const room = typeof data.room === 'string' && data.room.trim() ? data.room.trim() : meta.room;
      broadcastRoom(
        room,
        {
          ...data,
          senderId: meta.clientId,
          senderName: meta.username,
          serverTs: Date.now(),
        },
        ws,
      );
    }
  });

  ws.on('close', () => {
    const prevRoom = meta.room;
    wsClients.delete(ws);
    broadcastRoom(prevRoom, { type: 'presence:update', room: prevRoom, peers: roomPeers(prevRoom) });
  });
});

// Public Firebase client config for cold-start auto-hydration
app.get('/api/firebase-public-config', (_req, res) => {
  res.json(firebaseConfig);
});

// Health & Google Cloud status
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    cloudProjectId: firebaseConfig.projectId,
    firestoreDatabaseId: firebaseConfig.firestoreDatabaseId,
    wsConnections: wsClients.size,
    uptimeSec: Math.round(process.uptime()),
  });
});

// Sync a project's files to the live Express runtime host (/:slug and /hosted/:projectId)
app.post('/api/hosting/sync', async (req, res) => {
  try {
    const authUser = await verifyOptionalToken(req.headers.authorization);
    const { projectId, name, slug, files, githubUpstream } = req.body as {
      projectId?: string;
      name?: string;
      slug?: string;
      files?: HostedFileEntry[];
      githubUpstream?: GithubUpstreamMeta;
    };
    if (!projectId || !/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) {
      return res.status(400).json({ error: 'ID de projeto inválido.' });
    }
    const cleanSlug = typeof slug === 'string' && slug.trim() ? slug.trim() : undefined;
    if (cleanSlug && !isValidRootSlug(cleanSlug)) {
      return res.status(400).json({ error: 'Nome de link inválido. Use apenas letras, números, pontos (.) e traços (-).' });
    }
    if (!Array.isArray(files)) {
      return res.status(400).json({ error: 'Lista de arquivos inválida.' });
    }
    const existing = getBundle('projects', projectId);
    if (existing && existing.ownerId !== 'guest' && authUser && existing.ownerId !== authUser.uid) {
      return res.status(403).json({ error: 'Sem permissão para atualizar este projeto hospedado.' });
    }
    if (cleanSlug) {
      const mappedId = slugToProjectId.get(cleanSlug);
      const mappedBundle = mappedId ? getBundle('projects', mappedId) : null;
      if (mappedId && mappedId !== projectId && mappedBundle && mappedBundle.ownerId !== 'guest' && authUser && mappedBundle.ownerId !== authUser.uid) {
        return res.status(403).json({ error: 'Esse endereço já está em uso por outro usuário.' });
      }
    }

    const fileMap = new Map<string, HostedFileEntry>();
    for (const f of files) {
      if (!f || typeof f.path !== 'string') continue;
      const np = normPath(f.path);
      fileMap.set(np, {
        path: np,
        kind: f.kind === 'd' ? 'd' : 'f',
        content: typeof f.content === 'string' ? f.content : '',
        encoding: f.encoding === 'base64' ? 'base64' : 'utf8',
        mime: f.mime,
      });
    }

    if (existing?.slug && existing.slug !== cleanSlug && slugToProjectId.get(existing.slug) === projectId) {
      slugToProjectId.delete(existing.slug);
    }

    const cleanUpstream =
      githubUpstream && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(githubUpstream.repo)
        ? {
            repo: githubUpstream.repo,
            branch: githubUpstream.branch || 'main',
            sourcePath: githubUpstream.sourcePath || '',
            allPaths: Array.isArray(githubUpstream.allPaths) ? githubUpstream.allPaths : undefined,
          }
        : existing?.githubUpstream;

    const bundle: HostedBundle = {
      id: projectId,
      name: typeof name === 'string' && name.trim() ? name.trim() : projectId,
      slug: cleanSlug,
      ownerId: authUser?.uid ?? existing?.ownerId ?? 'guest',
      updatedAt: Date.now(),
      files: fileMap,
      githubUpstream: cleanUpstream,
    };
    hostedProjects.set(projectId, bundle);
    saveBundleToDisk('projects', bundle);
    if (cleanSlug) {
      slugToProjectId.set(cleanSlug, projectId);
      persistSlugIndex();
    }

    const liveUrl = cleanSlug ? `/${encodeURIComponent(cleanSlug)}` : `/hosted/${encodeURIComponent(projectId)}/`;
    broadcastRoom(`project:${projectId}`, {
      type: 'hosting:synced',
      projectId,
      fileCount: fileMap.size,
      url: liveUrl,
      serverTs: Date.now(),
    });

    res.json({
      ok: true,
      url: liveUrl,
      fileCount: fileMap.size,
    });
  } catch (err) {
    console.error('Hosting sync failed:', err);
    res.status(500).json({ error: 'Falha ao sincronizar hospedagem.' });
  }
});

// Publish static site files to Git X Pages runtime (/:slug)
app.post('/api/pages/publish', async (req, res) => {
  try {
    const authUser = await verifyOptionalToken(req.headers.authorization);
    const { slug, files, githubUpstream } = req.body as {
      slug?: string;
      files?: Array<{ path: string; content: string; encoding?: 'utf8' | 'base64'; mime?: string }>;
      githubUpstream?: GithubUpstreamMeta;
    };
    if (!slug || !isValidRootSlug(slug)) {
      return res.status(400).json({ error: 'Nome de site inválido. Use apenas letras, números, pontos (.) e traços (-).' });
    }
    if (!Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'Nenhum arquivo enviado para publicação.' });
    }
    const existing = getBundle('pages', slug);
    if (existing && existing.ownerId !== 'guest' && authUser && existing.ownerId !== authUser.uid) {
      return res.status(403).json({ error: 'Esse endereço já pertence a outro usuário.' });
    }

    const fileMap = new Map<string, HostedFileEntry>();
    for (const f of files) {
      if (!f || typeof f.path !== 'string') continue;
      const np = normPath(f.path);
      fileMap.set(np, {
        path: np,
        kind: 'f',
        content: typeof f.content === 'string' ? f.content : '',
        encoding: f.encoding === 'base64' ? 'base64' : 'utf8',
        mime: f.mime,
      });
    }

    const bundle: HostedBundle = {
      id: slug,
      name: slug,
      slug,
      ownerId: authUser?.uid ?? existing?.ownerId ?? 'guest',
      updatedAt: Date.now(),
      files: fileMap,
      githubUpstream,
    };
    hostedPages.set(slug, bundle);
    saveBundleToDisk('pages', bundle);

    const liveUrl = `/${encodeURIComponent(slug)}`;
    broadcastRoom('*', {
      type: 'pages:published',
      slug,
      fileCount: fileMap.size,
      url: liveUrl,
      serverTs: Date.now(),
    });

    res.json({
      ok: true,
      url: liveUrl,
      fileCount: fileMap.size,
    });
  } catch (err) {
    console.error('Pages publish failed:', err);
    res.status(500).json({ error: 'Falha ao publicar site no Git X Pages.' });
  }
});

async function syncGithubRepoToPageBundle(opts: {
  slug: string;
  repo: string;
  branch?: string;
  sourcePath?: string;
  ownerId: string;
  ghToken?: string;
}): Promise<{ sha: string; branch: string; sourcePath: string; fileCount: number; byteCount: number }> {
  const { slug, repo, ownerId, ghToken } = opts;
  const ghHeaders: Record<string, string> = {
    'User-Agent': 'GitX-Cloud-Runtime/1.0',
    Accept: 'application/vnd.github+json',
  };
  if (ghToken) ghHeaders.Authorization = `Bearer ${ghToken}`;

  let branch = opts.branch?.trim() || '';
  if (!branch) {
    const repoRes = await fetch(`https://api.github.com/repos/${repo}`, { headers: ghHeaders });
    if (!repoRes.ok) {
      const msg = await repoRes.text().catch(() => repoRes.statusText);
      const err = new Error(msg || 'Não foi possível acessar o repositório.') as Error & { status?: number };
      err.status = repoRes.status;
      throw err;
    }
    const repoJson = (await repoRes.json()) as { default_branch?: string };
    branch = repoJson.default_branch || 'main';
  }

  const refRes = await fetch(
    `https://api.github.com/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
    { headers: ghHeaders },
  );
  if (!refRes.ok) {
    const err = new Error(`Branch "${branch}" não encontrada em ${repo}.`) as Error & { status?: number };
    err.status = refRes.status;
    throw err;
  }
  const refJson = (await refRes.json()) as { object: { sha: string } };
  const sha = refJson.object.sha;

  const treeRes = await fetch(
    `https://api.github.com/repos/${repo}/git/trees/${sha}?recursive=1`,
    { headers: ghHeaders },
  );
  if (!treeRes.ok) {
    const err = new Error('Falha ao ler árvore de arquivos do repositório.') as Error & { status?: number };
    err.status = treeRes.status;
    throw err;
  }
  const treeJson = (await treeRes.json()) as {
    tree: Array<{ path: string; type: string; size?: number }>;
  };

  const blobs = (treeJson.tree || []).filter((x) => x.type === 'blob');
  let sourceDir = (opts.sourcePath || '').trim().replace(/^\/+|\/+$/g, '');
  if (!sourceDir) {
    if (blobs.some((b) => b.path === 'dist/index.html')) sourceDir = 'dist';
    else if (blobs.some((b) => b.path === 'build/index.html')) sourceDir = 'build';
    else if (blobs.some((b) => b.path === 'out/index.html')) sourceDir = 'out';
  }
  const prefix = sourceDir ? sourceDir + '/' : '';
  const targetBlobs = blobs.filter((b) => !prefix || b.path.startsWith(prefix));
  if (!targetBlobs.length) {
    const err = new Error('Nenhum arquivo encontrado na pasta de origem.') as Error & { status?: number };
    err.status = 400;
    throw err;
  }

  const fileMap = new Map<string, HostedFileEntry>();
  const allPaths: string[] = [];
  let totalBytes = 0;

  const eagerList: Array<{ ghPath: string; relPath: string }> = [];
  for (const b of targetBlobs) {
    const relPath = '/' + (prefix ? b.path.slice(prefix.length) : b.path);
    allPaths.push(normPath(relPath));
    totalBytes += b.size ?? 0;
    const e = extOf(relPath);
    const isCodeOrConfig =
      CODE_EXTS.has(e) ||
      e === 'html' ||
      e === 'htm' ||
      e === 'css' ||
      e === 'scss' ||
      e === 'json' ||
      e === 'svg' ||
      e === 'txt' ||
      e === 'md' ||
      e === 'xml';
    const sz = b.size ?? 0;
    if ((isCodeOrConfig && sz <= 3 * 1024 * 1024) || sz <= 180 * 1024) {
      eagerList.push({ ghPath: b.path, relPath });
    }
  }

  const CONCURRENCY = 10;
  for (let i = 0; i < eagerList.length; i += CONCURRENCY) {
    const chunk = eagerList.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(async ({ ghPath, relPath }) => {
        const bytes = await fetchGithubRawBytes(repo, branch, ghPath, ghToken);
        if (!bytes) return;
        const np = normPath(relPath);
        const text = isTextFilename(np);
        fileMap.set(np, {
          path: np,
          kind: 'f',
          content: text ? bytes.toString('utf8') : bytes.toString('base64'),
          encoding: text ? 'utf8' : 'base64',
          mime: guessMime(np),
        });
      }),
    );
  }

  const bundle: HostedBundle = {
    id: slug,
    name: slug,
    slug,
    ownerId,
    updatedAt: Date.now(),
    files: fileMap,
    githubUpstream: {
      repo,
      branch,
      sourcePath: sourceDir,
      allPaths,
    },
  };
  hostedPages.set(slug, bundle);
  saveBundleToDisk('pages', bundle);

  return {
    sha,
    branch,
    sourcePath: sourceDir,
    fileCount: targetBlobs.length,
    byteCount: totalBytes,
  };
}

const hydratingSlugs = new Map<string, Promise<HostedBundle | null>>();

async function hydrateProjectFilesFromFirestoreRest(
  projectId: string,
  meta: { name: string; slug: string; ownerId: string; sourceRepo?: string },
): Promise<HostedBundle | null> {
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/${encodeURIComponent(firebaseConfig.firestoreDatabaseId)}/documents/projects/${encodeURIComponent(projectId)}/files`;
  const fileMap = new Map<string, HostedFileEntry>();
  let pageToken = '';
  for (let page = 0; page < 4; page++) {
    const url = `${baseUrl}?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const res = await fetch(url);
    if (!res.ok) break;
    const json = (await res.json()) as {
      documents?: Array<{
        fields?: {
          path?: { stringValue?: string };
          kind?: { stringValue?: string };
          content?: { stringValue?: string };
        };
      }>;
      nextPageToken?: string;
    };
    for (const doc of json.documents ?? []) {
      const f = doc.fields;
      const rawPath = f?.path?.stringValue;
      if (!rawPath) continue;
      const np = normPath(rawPath);
      fileMap.set(np, {
        path: np,
        kind: f?.kind?.stringValue === 'd' ? 'd' : 'f',
        content: f?.content?.stringValue ?? '',
        encoding: 'utf8',
      });
    }
    if (!json.nextPageToken) break;
    pageToken = json.nextPageToken;
  }

  if (fileMap.size === 0 && meta.sourceRepo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(meta.sourceRepo)) {
    await syncGithubRepoToPageBundle({
      slug: meta.slug,
      repo: meta.sourceRepo,
      branch: '',
      sourcePath: '',
      ownerId: meta.ownerId,
    });
    return getBundle('pages', meta.slug);
  }

  if (fileMap.size === 0) return null;

  const bundle: HostedBundle = {
    id: projectId,
    name: meta.name || meta.slug,
    slug: meta.slug,
    ownerId: meta.ownerId || 'guest',
    updatedAt: Date.now(),
    files: fileMap,
    githubUpstream: meta.sourceRepo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(meta.sourceRepo)
      ? { repo: meta.sourceRepo, branch: 'HEAD' }
      : undefined,
  };
  hostedProjects.set(projectId, bundle);
  saveBundleToDisk('projects', bundle);
  slugToProjectId.set(meta.slug, projectId);
  persistSlugIndex();
  return bundle;
}

async function tryColdHydrateSiteFromFirestore(slug: string): Promise<HostedBundle | null> {
  const inflight = hydratingSlugs.get(slug);
  if (inflight) return inflight;

  const task = (async (): Promise<HostedBundle | null> => {
    const dbBase = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/${encodeURIComponent(firebaseConfig.firestoreDatabaseId)}/documents`;
    try {
      // 1. Check Git X Pages `sites` via runQuery (avoids intermittent getDoc 403 on nonexistent doc)
      const siteQueryRes = await fetch(`${dbBase}:runQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'sites' }],
            where: {
              compositeFilter: {
                op: 'AND',
                filters: [
                  {
                    fieldFilter: {
                      field: { fieldPath: 'slug' },
                      op: 'EQUAL',
                      value: { stringValue: slug },
                    },
                  },
                  {
                    fieldFilter: {
                      field: { fieldPath: 'isPublic' },
                      op: 'EQUAL',
                      value: { booleanValue: true },
                    },
                  },
                ],
              },
            },
            limit: 1,
          },
        }),
      });
      if (siteQueryRes.ok) {
        const siteRows = (await siteQueryRes.json()) as Array<{
          document?: {
            fields?: {
              repo?: { stringValue?: string };
              branch?: { stringValue?: string };
              sourcePath?: { stringValue?: string };
              ownerId?: { stringValue?: string };
            };
          };
        }>;
        const sf = siteRows.find((r) => r.document?.fields)?.document?.fields;
        const repo = sf?.repo?.stringValue;
        if (repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
          await syncGithubRepoToPageBundle({
            slug,
            repo,
            branch: sf?.branch?.stringValue || '',
            sourcePath: sf?.sourcePath?.stringValue || '',
            ownerId: sf?.ownerId?.stringValue || 'guest',
          });
          const hydrated = getBundle('pages', slug);
          if (hydrated) return hydrated;
        }
      }

      // 2. Check public `projects` matching `slug == slug && isPublic == true`
      const queryRes = await fetch(`${dbBase}:runQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'projects' }],
            where: {
              compositeFilter: {
                op: 'AND',
                filters: [
                  {
                    fieldFilter: {
                      field: { fieldPath: 'slug' },
                      op: 'EQUAL',
                      value: { stringValue: slug },
                    },
                  },
                  {
                    fieldFilter: {
                      field: { fieldPath: 'isPublic' },
                      op: 'EQUAL',
                      value: { booleanValue: true },
                    },
                  },
                ],
              },
            },
            limit: 1,
          },
        }),
      });
      if (queryRes.ok) {
        const rows = (await queryRes.json()) as Array<{
          document?: {
            name?: string;
            fields?: {
              id?: { stringValue?: string };
              name?: { stringValue?: string };
              ownerId?: { stringValue?: string };
              sourceRepo?: { stringValue?: string };
            };
          };
        }>;
        const matched = rows.find((r) => r.document?.fields);
        const fields = matched?.document?.fields;
        const docId = fields?.id?.stringValue || matched?.document?.name?.split('/').pop();
        if (docId) {
          return await hydrateProjectFilesFromFirestoreRest(docId, {
            name: fields?.name?.stringValue || slug,
            slug,
            ownerId: fields?.ownerId?.stringValue || 'guest',
            sourceRepo: fields?.sourceRepo?.stringValue,
          });
        }
      }

      return null;
    } catch {
      return null;
    } finally {
      hydratingSlugs.delete(slug);
    }
  })();

  hydratingSlugs.set(slug, task);
  return task;
}

// Direct GitHub Pages publisher (fast server-side sync, supports 100MB repos & large assets without cloning)
app.post('/api/pages/publish-github', async (req, res) => {
  try {
    const authUser = await verifyOptionalToken(req.headers.authorization);
    const ghToken = typeof req.headers['x-github-token'] === 'string' ? req.headers['x-github-token'].trim() : undefined;
    const { slug, repo, branch: reqBranch, sourcePath: reqSourcePath } = req.body as {
      slug?: string;
      repo?: string;
      branch?: string;
      sourcePath?: string;
    };

    if (!slug || !isValidRootSlug(slug)) {
      return res.status(400).json({ error: 'Nome de site inválido. Use apenas letras, números, pontos (.) e traços (-).' });
    }
    if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      return res.status(400).json({ error: 'Repositório GitHub inválido.' });
    }
    const existing = getBundle('pages', slug);
    if (existing && existing.ownerId !== 'guest' && authUser && existing.ownerId !== authUser.uid) {
      return res.status(403).json({ error: 'Esse endereço já pertence a outro usuário.' });
    }

    const result = await syncGithubRepoToPageBundle({
      slug,
      repo,
      branch: reqBranch,
      sourcePath: reqSourcePath,
      ownerId: authUser?.uid ?? existing?.ownerId ?? 'guest',
      ghToken,
    });

    const liveUrl = `/${encodeURIComponent(slug)}`;
    broadcastRoom('*', {
      type: 'pages:published',
      slug,
      fileCount: result.fileCount,
      url: liveUrl,
      serverTs: Date.now(),
    });

    res.json({
      ok: true,
      url: liveUrl,
      ...result,
    });
  } catch (err) {
    const typed = err as Error & { status?: number };
    if (typed.status && typed.status >= 400 && typed.status < 500) {
      return res.status(typed.status).json({ error: typed.message });
    }
    console.error('GitHub direct pages publish failed:', err);
    res.status(500).json({ error: 'Falha ao publicar repositório do GitHub.' });
  }
});

// Server-side GitHub ZIP download proxy
app.get('/api/github/zipball', async (req, res) => {
  const repo = String(req.query.repo ?? '').trim();
  const branch = String(req.query.branch ?? 'main').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return res.status(400).json({ error: 'Repositório inválido.' });
  }
  const token = req.headers.authorization;
  const headers: Record<string, string> = {
    'User-Agent': 'GitX-Cloud-Proxy/1.0',
    Accept: 'application/vnd.github+json',
  };
  if (token) headers.Authorization = token;

  try {
    const url = `https://api.github.com/repos/${repo}/zipball/${encodeURIComponent(branch)}`;
    const upstream = await fetch(url, { headers, redirect: 'follow' });
    if (!upstream.ok) {
      const msg = await upstream.text().catch(() => upstream.statusText);
      return res.status(upstream.status).json({ error: msg || 'Erro ao baixar ZIP do GitHub.' });
    }
    const arrayBuf = await upstream.arrayBuffer();
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${repo.split('/')[1]}-${branch}.zip"`);
    res.send(Buffer.from(arrayBuf));
  } catch (err) {
    console.error('GitHub zipball proxy error:', err);
    res.status(502).json({ error: 'Falha ao buscar arquivo ZIP no GitHub.' });
  }
});

function lookupBundleEntry(bundle: HostedBundle, reqPath: string, rootDir: string): HostedFileEntry | undefined {
  return (
    bundle.files.get(reqPath) ??
    (rootDir !== '/' ? bundle.files.get(normPath(rootDir + reqPath)) : undefined) ??
    bundle.files.get(normPath('/public' + reqPath)) ??
    (rootDir !== '/' ? bundle.files.get(normPath(rootDir + '/public' + reqPath)) : undefined)
  );
}

async function resolveUpstreamEntry(
  kind: 'projects' | 'pages',
  bundle: HostedBundle,
  reqPath: string,
  rootDir: string,
): Promise<HostedFileEntry | undefined> {
  const up = bundle.githubUpstream;
  if (!up) return undefined;
  let branch = up.branch || 'main';
  if (branch === 'HEAD') {
    try {
      const r = await fetch(`https://api.github.com/repos/${up.repo}`, {
        headers: { 'User-Agent': 'GitX-Cloud-Runtime/1.0', Accept: 'application/vnd.github+json' },
      });
      if (r.ok) {
        const j = (await r.json()) as { default_branch?: string };
        if (j.default_branch) {
          branch = j.default_branch;
          up.branch = branch;
        }
      }
    } catch {
      branch = 'main';
    }
  }

  const prefix = up.sourcePath ? up.sourcePath.replace(/^\/+|\/+$/g, '') + '/' : '';
  const candidates = Array.from(
    new Set([
      normPath(reqPath),
      ...(rootDir !== '/' ? [normPath(rootDir + reqPath)] : []),
      normPath('/public' + reqPath),
      ...(rootDir !== '/' ? [normPath(rootDir + '/public' + reqPath)] : []),
    ]),
  );

  for (const rel of candidates) {
    const ghPath = prefix + rel.slice(1);
    const bytes = await fetchGithubRawBytes(up.repo, branch, ghPath);
    if (!bytes) continue;
    const text = isTextFilename(rel);
    const entry: HostedFileEntry = {
      path: rel,
      kind: 'f',
      content: text ? bytes.toString('utf8') : bytes.toString('base64'),
      encoding: text ? 'utf8' : 'base64',
      mime: guessMime(rel),
    };
    bundle.files.set(rel, entry);
    if (bytes.length <= 3 * 1024 * 1024) {
      saveBundleToDisk(kind, bundle);
    }
    return entry;
  }
  return undefined;
}

// Helper to serve hosted projects & Git X Pages
async function serveHostedBundle(
  kind: 'projects' | 'pages',
  basePrefix: string,
  req: express.Request,
  res: express.Response,
  overrideId?: string,
  publicSlug?: string,
  overrideReqPath?: string,
) {
  const id = overrideId ?? String(req.params.id ?? '');
  const bundle = getBundle(kind, id);
  if (!bundle) {
    return res.status(404).send(`<!doctype html><html><body style="font-family:sans-serif;padding:40px;background:#141414;color:#ECECEC"><h1>Site não encontrado no cache do servidor</h1><p>Abra o projeto no Git X e clique em <b>Executar</b> ou <b>Publicar</b>.</p></body></html>`);
  }

  const rawRest = overrideReqPath ?? (req.params[0] ? '/' + String(req.params[0]) : '/');
  const reqPath = normPath(rawRest);
  const allEntries = Array.from(bundle.files.values());
  const det = detectProject(allEntries, bundle.githubUpstream?.allPaths);
  const fileSet = new Set(allEntries.filter((f) => f.kind === 'f').map((f) => f.path));
  for (const p of bundle.githubUpstream?.allPaths ?? []) fileSet.add(normPath(p));

  const urlSlug = publicSlug ?? id;
  const basePath = basePrefix ? `${basePrefix}/${encodeURIComponent(urlSlug)}` : `/${encodeURIComponent(urlSlug)}`;

  const wantModule = req.query.module === '1';
  const wantImport = req.query.import === '1';
  const wantText = req.query.text === '1';
  const wantUrl = req.query.url === '1';

  // Vercel-style Serverless /api/* & package.json API handler execution
  const isApiPath = reqPath === '/api' || reqPath.startsWith('/api/');
  if (isApiPath) {
    const match = matchVercelApiRoute(reqPath, det.apiRoutes, det.apiDir);
    if (match) {
      if (!bundle.files.has(match.filePath)) {
        await resolveUpstreamEntry(kind, bundle, match.filePath, det.rootDir);
      }
      await executeServerlessHandler({
        files: bundle.files,
        det,
        entryFile: match.filePath,
        req,
        res,
        routePath: reqPath,
        routeParams: match.params,
      });
      return;
    }
    if (det.apiEntry) {
      if (!bundle.files.has(det.apiEntry)) {
        await resolveUpstreamEntry(kind, bundle, det.apiEntry, det.rootDir);
      }
      const handled = await executeServerlessHandler({
        files: bundle.files,
        det,
        entryFile: det.apiEntry,
        req,
        res,
        routePath: reqPath,
      });
      if (handled) return;
    }
    return res.status(404).json({ error: 'Rota API não encontrada.', route: reqPath });
  }

  if (reqPath === '/' || reqPath === '/index.html') {
    let entryNode = det.entryHtml ? lookupBundleEntry(bundle, det.entryHtml, det.rootDir) : bundle.files.get('/index.html');
    if (!entryNode && det.entryHtml) {
      entryNode = await resolveUpstreamEntry(kind, bundle, det.entryHtml, det.rootDir);
    }
    const rawHtml = entryNode ? decodeDataUrlOrText(entryNode.content).buffer.toString('utf8') : null;

    if (rawHtml === null && !det.entryModule && det.kind === 'api') {
      if (det.apiEntry) {
        if (!bundle.files.has(det.apiEntry)) {
          await resolveUpstreamEntry(kind, bundle, det.apiEntry, det.rootDir);
        }
        const handled = await executeServerlessHandler({
          files: bundle.files,
          det,
          entryFile: det.apiEntry,
          req,
          res,
          routePath: '/',
        });
        if (handled) return;
      }
      const rootApiMatch = matchVercelApiRoute('/api', det.apiRoutes, det.apiDir);
      if (rootApiMatch) {
        if (!bundle.files.has(rootApiMatch.filePath)) {
          await resolveUpstreamEntry(kind, bundle, rootApiMatch.filePath, det.rootDir);
        }
        const handled = await executeServerlessHandler({
          files: bundle.files,
          det,
          entryFile: rootApiMatch.filePath,
          req,
          res,
          routePath: '/',
          routeParams: rootApiMatch.params,
        });
        if (handled) return;
      }
      return res.status(404).json({ error: 'Rota não encontrada.', route: '/' });
    }

    if (kind === 'pages' && rawHtml !== null && det.kind === 'html' && !det.entryModule && !det.hasApi) {
      let html = rawHtml;
      if (!/<base\b/i.test(html)) {
        const baseTag = `<base href="${basePath}/">`;
        html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${baseTag}`) : baseTag + html;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(html);
    }
    const extraSpecs = extractBareSpecifiers(allEntries);
    const needsTailwind = det.isTailwindV4 || allEntries.some((f) => /class(Name)?=/.test(f.content));
    const rendered = buildHtmlEntry({
      det,
      rawHtml,
      basePath,
      extraSpecifiers: extraSpecs,
      needsTailwind,
      projectName: bundle.name,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(rendered);
  }

  if (reqPath === '/__gitx_url' || reqPath === '/__gitx_raw') {
    const targetUrl = String(req.query.u ?? '').trim();
    if (!/^https:\/\/(?:cdn\.jsdelivr\.net|esm\.sh|unpkg\.com)\//i.test(targetUrl)) {
      return res.status(400).send('throw new Error("URL de asset CDN inválida.");');
    }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    if (reqPath === '/__gitx_url') {
      return res.send(`export default ${JSON.stringify(targetUrl)};`);
    }
    try {
      const upstream = await fetch(targetUrl);
      if (!upstream.ok) return res.status(upstream.status).send(`throw new Error("Falha ao buscar asset CDN.");`);
      const text = await upstream.text();
      return res.send(`export default ${JSON.stringify(text)};`);
    } catch {
      return res.status(502).send('throw new Error("Erro de rede ao buscar asset CDN.");');
    }
  }

  let entry = lookupBundleEntry(bundle, reqPath, det.rootDir);
  if (!entry) {
    entry = await resolveUpstreamEntry(kind, bundle, reqPath, det.rootDir);
  }
  if (!entry) {
    if (det.apiEntry) {
      if (!bundle.files.has(det.apiEntry)) {
        await resolveUpstreamEntry(kind, bundle, det.apiEntry, det.rootDir);
      }
      const handled = await executeServerlessHandler({
        files: bundle.files,
        det,
        entryFile: det.apiEntry,
        req,
        res,
        routePath: reqPath,
      });
      if (handled) return;
    }
    if (!extOf(reqPath) && det.entryHtml) {
      const entryNode = lookupBundleEntry(bundle, det.entryHtml, det.rootDir);
      if (entryNode) {
        const rawHtml = decodeDataUrlOrText(entryNode.content).buffer.toString('utf8');
        const rendered = buildHtmlEntry({
          det,
          rawHtml,
          basePath,
          extraSpecifiers: extractBareSpecifiers(allEntries),
          needsTailwind: det.isTailwindV4 || allEntries.some((f) => /class(Name)?=/.test(f.content)),
          projectName: bundle.name,
        });
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(rendered);
      }
    }
    return res.status(404).send('Arquivo não encontrado.');
  }

  const decoded = entry.encoding === 'base64'
    ? Buffer.from(entry.content, 'base64')
    : decodeDataUrlOrText(entry.content).buffer;
  const e = extOf(entry.path);

  if (wantText) {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    return res.send(`export default ${JSON.stringify(decoded.toString('utf8'))};`);
  }

  if (wantUrl) {
    const publicRel = entry.path.startsWith('/public/') ? entry.path.slice('/public'.length) : entry.path;
    const assetUrl = `${basePath}${publicRel.split('/').map(encodeURIComponent).join('/')}`;
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    return res.send(`export default ${JSON.stringify(assetUrl)};`);
  }

  if (wantImport) {
    if (e === 'css') {
      const css = rewriteCssAssets(decoded.toString('utf8'), entry.path, basePath);
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      return res.send(cssToJsModule(css, entry.path));
    }
    if (e === 'json') {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      return res.send(`export default ${decoded.toString('utf8')};`);
    }
  }

  if (e === 'vue') {
    try {
      const compiled = compileVueSfc(entry.path, decoded.toString('utf8'), basePath, fileSet, det.aliases);
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      return res.send(compiled);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao compilar .vue';
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      return res.send(`throw new Error(${JSON.stringify(msg)});`);
    }
  }

  if (wantModule || e === 'ts' || e === 'tsx' || e === 'jsx') {
    const transpiled = transpileModule(entry.path, decoded.toString('utf8'), basePath, fileSet, det.aliases);
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    return res.send(transpiled);
  }

  if (e === 'css') {
    const rawCss = decoded.toString('utf8').replace(/@import\s+["']tailwindcss["'];?/g, '');
    const css = rewriteCssAssets(rawCss, entry.path, basePath);
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
    return res.send(css);
  }

  res.setHeader('Content-Type', entry.mime || guessMime(entry.path));
  return res.send(decoded);
}

function renderColdStartHydrator(slug: string): string {
  const safeSlug = slug.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Carregando /${safeSlug} · Git X</title>
  <style>
    body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;background:#141414;color:#ECECEC;font-family:system-ui,-apple-system,sans-serif;padding:24px}
    .card{max-width:420px;width:100%;background:#1E1E1E;border:1px solid #2E2E2E;border-radius:12px;padding:24px;text-align:center}
    .dot{width:12px;height:12px;border-radius:50%;background:#4CAF50;margin:0 auto 14px;animation:pulse 1s infinite}
    @keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(.85)}}
    a{display:inline-block;margin-top:16px;padding:9px 16px;border-radius:8px;background:#388E3C;color:#fff;text-decoration:none;font-size:13px;font-weight:600}
    p{color:#9E9E9E;font-size:13px;line-height:1.5;margin:8px 0 0}
  </style>
</head>
<body>
  <div class="card">
    <div class="dot" id="dot"></div>
    <h1 id="title" style="margin:0;font-size:16px">Conectando /${safeSlug}...</h1>
    <p id="msg">Buscando arquivos na Google Cloud...</p>
    <div id="action"></div>
  </div>
  <script type="module">
    const slug = ${JSON.stringify(slug)};
    const titleEl = document.getElementById('title');
    const msgEl = document.getElementById('msg');
    const dotEl = document.getElementById('dot');
    const actEl = document.getElementById('action');

    function notFound(reason) {
      dotEl.style.display = 'none';
      titleEl.textContent = 'Site não encontrado';
      msgEl.textContent = reason || 'Este endereço ainda não foi publicado no Git X.';
      actEl.innerHTML = '<a href="/">Abrir Git X</a>';
    }

    (async () => {
      let currentUser = null;
      let permDenied = false;
      try {
        const cfg = await (await fetch('/api/firebase-public-config')).json();
        const { initializeApp } = await import('https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js');
        const { getAuth, onAuthStateChanged } = await import('https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js');
        const { getFirestore, collection, query, where, limit, getDocs } = await import('https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js');
        const app = initializeApp(cfg);
        const auth = getAuth(app);
        const db = getFirestore(app, cfg.firestoreDatabaseId);

        currentUser = await new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) { settled = true; resolve(auth.currentUser); }
          }, 1500);
          const unsub = onAuthStateChanged(auth, (u) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              try { unsub(); } catch {}
              resolve(u);
            }
          });
        });

        const idToken = currentUser ? await currentUser.getIdToken().catch(() => '') : '';
        const authHeaders = idToken
          ? { 'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken }
          : { 'Content-Type': 'application/json' };

        // 1. Try Git X Pages sites (query-based so missing slug never throws getDoc 403)
        let siteDoc = null;
        try {
          const pubSiteSnap = await getDocs(
            query(collection(db, 'sites'), where('slug', '==', slug), where('isPublic', '==', true), limit(1)),
          );
          if (!pubSiteSnap.empty) siteDoc = pubSiteSnap.docs[0].data();
        } catch (err) {
          if (err && (err.code === 'permission-denied' || String(err.message || '').includes('permission'))) {
            permDenied = true;
          }
        }

        if (!siteDoc && currentUser) {
          try {
            const ownSiteSnap = await getDocs(
              query(collection(db, 'sites'), where('slug', '==', slug), where('ownerId', '==', currentUser.uid), limit(1)),
            );
            if (!ownSiteSnap.empty) siteDoc = ownSiteSnap.docs[0].data();
          } catch {}
        }

        if (siteDoc && siteDoc.repo) {
          msgEl.textContent = 'Sincronizando repositório ' + siteDoc.repo + '...';
          const r = await fetch('/api/pages/publish-github', {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              slug,
              repo: siteDoc.repo,
              branch: siteDoc.branch || '',
              sourcePath: siteDoc.sourcePath || '',
            }),
          });
          if (r.ok) {
            location.reload();
            return;
          }
        }

        // 2. Try matching project (public first, then user's own project if signed in)
        let projDoc = null;
        try {
          const pubQ = query(collection(db, 'projects'), where('slug', '==', slug), where('isPublic', '==', true), limit(1));
          const pubSnap = await getDocs(pubQ);
          if (!pubSnap.empty) projDoc = pubSnap.docs[0].data();
        } catch (err) {
          if (err && (err.code === 'permission-denied' || String(err.message || '').includes('permission'))) {
            permDenied = true;
          }
        }

        if (!projDoc && currentUser) {
          try {
            const ownQ = query(collection(db, 'projects'), where('slug', '==', slug), where('ownerId', '==', currentUser.uid), limit(1));
            const ownSnap = await getDocs(ownQ);
            if (!ownSnap.empty) projDoc = ownSnap.docs[0].data();
          } catch {}
        }

        if (projDoc) {
          msgEl.textContent = 'Carregando projeto ' + (projDoc.name || slug) + '...';
          const filesSnap = await getDocs(query(collection(db, 'projects', projDoc.id, 'files'), limit(500)));
          const files = filesSnap.docs.map((d) => {
            const f = d.data();
            return { path: f.path, kind: f.kind, content: f.content };
          });
          if (files.length > 0) {
            const r = await fetch('/api/hosting/sync', {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({
                projectId: projDoc.id,
                name: projDoc.name,
                slug,
                files,
                githubUpstream: projDoc.sourceRepo ? { repo: projDoc.sourceRepo, branch: 'HEAD' } : undefined,
              }),
            });
            if (r.ok) {
              location.reload();
              return;
            }
          } else if (projDoc.sourceRepo) {
            const r = await fetch('/api/pages/publish-github', {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ slug, repo: projDoc.sourceRepo }),
            });
            if (r.ok) {
              location.reload();
              return;
            }
          }
        }

        if (permDenied && !currentUser) {
          notFound('Este site é privado. Entre com sua conta Google no Git X para acessá-lo.');
          return;
        }
        notFound();
      } catch {
        if (permDenied && !currentUser) {
          notFound('Este site é privado. Entre com sua conta Google no Git X para acessá-lo.');
          return;
        }
        notFound('Este endereço ainda não foi publicado no Git X.');
      }
    })();
  </script>
</body>
</html>`;
}

app.all('/hosted/:id', (req, res) => {
  if ((req.method === 'GET' || req.method === 'HEAD') && !req.originalUrl.endsWith('/')) {
    return res.redirect(301, req.originalUrl + '/');
  }
  return void serveHostedBundle('projects', '/hosted', req, res);
});
app.all('/hosted/:id/*', (req, res) => void serveHostedBundle('projects', '/hosted', req, res));

app.all('/pages/:id', (req, res) => {
  if ((req.method === 'GET' || req.method === 'HEAD') && !req.originalUrl.endsWith('/')) {
    return res.redirect(301, req.originalUrl + '/');
  }
  return void serveHostedBundle('pages', '/pages', req, res);
});
app.all('/pages/:id/*', (req, res) => void serveHostedBundle('pages', '/pages', req, res));

// Unprefixed Vercel-style /api/* fallback (e.g. GET /api/busca.js directly or from hosted referer)
const RESERVED_GITX_API_RE = /^\/api\/(?:health|firebase-public-config|hosting|pages|github)(?:\/|$)/;
async function handleUnprefixedApiRoute(req: express.Request, res: express.Response) {
  const reqPath = normPath(req.path);
  if (RESERVED_GITX_API_RE.test(reqPath)) {
    return res.status(404).json({ error: 'Endpoint não encontrado.' });
  }

  // 1. Prefer bundle indicated by Referer (e.g. fetch('/api/busca.js') from /meu-site/)
  const refHeader = req.get('referer');
  if (refHeader) {
    try {
      const refPath = new URL(refHeader).pathname;
      const hostedMatch = refPath.match(/^\/hosted\/([^/]+)/);
      if (hostedMatch?.[1]) {
        const b = getBundle('projects', decodeURIComponent(hostedMatch[1]));
        if (b) {
          const det = detectProject(Array.from(b.files.values()), b.githubUpstream?.allPaths);
          if (bundleCanHandleApiPath(b.files, det, reqPath)) {
            return void (await serveHostedBundle('projects', '/hosted', req, res, b.id, b.id, reqPath));
          }
        }
      }
      const rootSlugMatch = refPath.match(/^\/([^/]+)/);
      const refSlug = rootSlugMatch?.[1] ? decodeURIComponent(rootSlugMatch[1]) : '';
      if (refSlug && isValidRootSlug(refSlug)) {
        const pb = getBundle('pages', refSlug);
        if (pb) {
          const det = detectProject(Array.from(pb.files.values()), pb.githubUpstream?.allPaths);
          if (bundleCanHandleApiPath(pb.files, det, reqPath)) {
            return void (await serveHostedBundle('pages', '', req, res, refSlug, refSlug, reqPath));
          }
        }
        const pid = slugToProjectId.get(refSlug);
        const prb = pid ? getBundle('projects', pid) : null;
        if (prb) {
          const det = detectProject(Array.from(prb.files.values()), prb.githubUpstream?.allPaths);
          if (bundleCanHandleApiPath(prb.files, det, reqPath)) {
            return void (await serveHostedBundle('projects', '', req, res, prb.id, refSlug, reqPath));
          }
        }
      }
    } catch {
      // Ignore malformed Referer
    }
  }

  // 2. Otherwise search published public sites sorted by most recently updated
  for (const item of listPublicBundlesSorted()) {
    const det = detectProject(Array.from(item.bundle.files.values()), item.bundle.githubUpstream?.allPaths);
    if (bundleCanHandleApiPath(item.bundle.files, det, reqPath)) {
      return void (await serveHostedBundle(item.kind, '', req, res, item.bundle.id, item.slug, reqPath));
    }
  }

  return res.status(404).json({
    error: 'Nenhuma API publicada encontrou esta rota.',
    route: reqPath,
  });
}

app.all('/api', (req, res) => void handleUnprefixedApiRoute(req, res));
app.all('/api/*', (req, res) => void handleUnprefixedApiRoute(req, res));

// Root-level clean site URLs: site.exemple/nome-do-site
async function handleRootSiteRoute(req: express.Request, res: express.Response, next: express.NextFunction) {
  const slug = String(req.params.slug ?? '');
  if (!isValidRootSlug(slug)) return next();

  let pageBundle = getBundle('pages', slug);
  if (pageBundle) {
    return await serveHostedBundle('pages', '', req, res, slug, slug);
  }

  let projectId = slugToProjectId.get(slug);
  if (projectId && getBundle('projects', projectId)) {
    return await serveHostedBundle('projects', '', req, res, projectId, slug);
  }

  // Cold start auto-hydrate from Firestore public sites/{slug} or public projects (works across restarts & shared URLs)
  const hydrated = await tryColdHydrateSiteFromFirestore(slug);
  if (hydrated) {
    pageBundle = getBundle('pages', slug);
    if (pageBundle) {
      return await serveHostedBundle('pages', '', req, res, slug, slug);
    }
    projectId = slugToProjectId.get(slug);
    if (projectId && getBundle('projects', projectId)) {
      return await serveHostedBundle('projects', '', req, res, projectId, slug);
    }
  }

  // Fallback for private sites/projects or private GitHub repos using user's Firebase Auth session in browser
  const restPath = req.params[0] ? '/' + String(req.params[0]) : '/';
  const isHtmlNav =
    !restPath.startsWith('/api') &&
    !extOf(req.path) &&
    (req.headers.accept || '').includes('text/html');
  if (isHtmlNav) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(renderColdStartHydrator(slug));
  }

  return next();
}

app.all('/:slug', (req, res, next) => void handleRootSiteRoute(req, res, next));
app.all('/:slug/*', (req, res, next) => void handleRootSiteRoute(req, res, next));

async function startServer() {
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Git X server listening on http://0.0.0.0:${PORT} (Cloud Project: ${firebaseConfig.projectId})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
