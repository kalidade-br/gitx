import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Download,
  ExternalLink,
  FilePlus2,
  FolderGit2,
  FolderPlus,
  FolderUp,
  GitFork,
  Globe,
  History,
  KeyRound,
  MoreVertical,
  Pencil,
  Play,
  Plus,
  Rocket,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import * as G from '../lib/github';
import {
  createCloudProject,
  deleteCloudGithubKey,
  deleteCloudGithubRepo,
  deleteStaticSiteRecord,
  listSavedGithubRepos,
  listSiteDeployments,
  listUserSites,
  makeSafeId,
  pathToFileId,
  recordDeploymentLog,
  saveCloudGithubKey,
  saveCloudGithubRepo,
  saveStaticSiteRecord,
  upsertCloudFiles,
  type CloudFileNode,
  type CloudProject,
  type DeploymentLogRecord,
  type SavedGithubRepo,
  type StaticSiteRecord,
} from '../lib/firebase';
import { bytesToContentString, formatBytes, formatDateShort, formatDateTime, isTextFile } from '../lib/file-utils';
import { realtime } from '../lib/realtime';
import { CodeEditorModal } from './CodeEditorModal';
import { writeLocalProjectFiles } from './ArquivosWorkspace';
import { ZFileTile, ZFolderTile } from './ZArchiverIcons';
import type { WorkspaceHeaderMeta } from '../App';

interface GithubWorkspaceProps {
  user: User | null;
  username: string;
  connected: boolean;
  refreshSignal?: number;
  onHeaderMetaChange?: (meta: WorkspaceHeaderMeta) => void;
  onConnectionChange: (connected: boolean) => void;
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
  onClonedToArquivos: (project: CloudProject) => void;
}

const LOCAL_PROJECTS_KEY = 'gitx_local_projects_v1';
const LOCAL_SAVED_REPOS_KEY = 'gitx_local_saved_repos_v1';

function readLocalSavedRepos(): G.GithubRepo[] {
  try {
    const raw = localStorage.getItem(LOCAL_SAVED_REPOS_KEY);
    return raw ? (JSON.parse(raw) as G.GithubRepo[]) : [];
  } catch {
    return [];
  }
}

function writeLocalSavedRepos(list: G.GithubRepo[]) {
  try {
    localStorage.setItem(LOCAL_SAVED_REPOS_KEY, JSON.stringify(list.slice(0, 60)));
  } catch {
    // ignore
  }
}

function savedToGithubRepo(s: SavedGithubRepo): G.GithubRepo {
  return {
    id: Math.abs(
      Array.from(s.fullName).reduce((acc, c) => ((acc << 5) - acc + c.charCodeAt(0)) | 0, 0),
    ),
    name: s.name,
    full_name: s.fullName,
    private: s.isPrivate,
    description: s.description || null,
    default_branch: s.defaultBranch || 'main',
    html_url: `https://github.com/${s.fullName}`,
    updated_at: typeof s.updatedAt === 'string' ? s.updatedAt : new Date().toISOString(),
    language: s.language || null,
  };
}

export function GithubWorkspace({
  user,
  username,
  connected,
  refreshSignal = 0,
  onHeaderMetaChange,
  onConnectionChange,
  onNotify,
  onClonedToArquivos,
}: GithubWorkspaceProps) {
  const [tokenInput, setTokenInput] = useState('');
  const [editingKey, setEditingKey] = useState(false);
  const [ghUser, setGhUser] = useState<G.GithubUser | null>(null);
  const [repos, setRepos] = useState<G.GithubRepo[] | null>(null);
  const [repoQuery, setRepoQuery] = useState('');
  const [selectedRepo, setSelectedRepo] = useState<G.GithubRepo | null>(null);
  const [branch, setBranch] = useState('');
  const [branchList, setBranchList] = useState<string[]>([]);
  const [cwd, setCwd] = useState('');
  const [entries, setEntries] = useState<G.GithubEntry[] | null>(null);
  const [fileQuery, setFileQuery] = useState('');
  const [busy, setBusy] = useState('');
  const [fabOpen, setFabOpen] = useState(false);

  // Sub-views
  const [showHistory, setShowHistory] = useState(false);
  const [commits, setCommits] = useState<G.CommitRecord[]>([]);
  const [showPages, setShowPages] = useState(false);
  const [showSitesList, setShowSitesList] = useState(false);
  const [sites, setSites] = useState<StaticSiteRecord[]>([]);
  const [siteSlug, setSiteSlug] = useState('');
  const [siteSourcePath, setSiteSourcePath] = useState('');
  const [siteLogs, setSiteLogs] = useState<Record<string, DeploymentLogRecord[]>>({});
  const [expandedSite, setExpandedSite] = useState<string | null>(null);
  const [quickRepoInput, setQuickRepoInput] = useState('');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  // Editor & modals
  const [editingFile, setEditingFile] = useState<{ path: string; content: string } | null>(null);
  const [savingEditor, setSavingEditor] = useState(false);
  const [menuRepo, setMenuRepo] = useState<G.GithubRepo | null>(null);
  const [menuEntry, setMenuEntry] = useState<G.GithubEntry | null>(null);
  const [modal, setModal] = useState<
    | { type: 'createRepo' }
    | { type: 'importRepo' }
    | { type: 'deleteRepo'; repo: G.GithubRepo }
    | { type: 'newFile' }
    | { type: 'newFolder' }
    | { type: 'rename'; entry: G.GithubEntry }
    | { type: 'deleteEntry'; entry: G.GithubEntry }
    | { type: 'zipUpload'; file?: File; existingPath?: string }
    | null
  >(null);
  const [valA, setValA] = useState('');
  const [valB, setValB] = useState('');
  const [flagA, setFlagA] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);

  const rememberRepo = useCallback(
    async (repo: G.GithubRepo) => {
      if (user) {
        await saveCloudGithubRepo(user.uid, {
          fullName: repo.full_name,
          name: repo.name,
          defaultBranch: repo.default_branch,
          description: repo.description,
          language: repo.language,
          isPrivate: repo.private,
        }).catch(() => {});
      } else {
        const cur = readLocalSavedRepos().filter((r) => r.full_name.toLowerCase() !== repo.full_name.toLowerCase());
        writeLocalSavedRepos([repo, ...cur]);
      }
    },
    [user],
  );

  const loadAccountAndRepos = useCallback(async () => {
    setBusy('Carregando repositórios...');
    try {
      const mergedMap = new Map<string, G.GithubRepo>();

      // 1. Load saved repos from Google Cloud (or local storage if guest)
      if (user) {
        const localSaved = readLocalSavedRepos();
        if (localSaved.length > 0) {
          for (const lr of localSaved) {
            await saveCloudGithubRepo(user.uid, {
              fullName: lr.full_name,
              name: lr.name,
              defaultBranch: lr.default_branch,
              description: lr.description,
              language: lr.language,
              isPrivate: lr.private,
            }).catch(() => {});
          }
          localStorage.removeItem(LOCAL_SAVED_REPOS_KEY);
        }

        const [savedCloud, userSites] = await Promise.all([
          listSavedGithubRepos(user.uid).catch(() => []),
          listUserSites(user.uid).catch(() => []),
        ]);
        for (const sr of savedCloud) {
          mergedMap.set(sr.fullName.toLowerCase(), savedToGithubRepo(sr));
        }
        setSites(userSites);
      } else {
        for (const lr of readLocalSavedRepos()) {
          mergedMap.set(lr.full_name.toLowerCase(), lr);
        }
      }

      // 2. If an optional GitHub Key is present, fetch authenticated repos too
      if (G.getToken()) {
        try {
          const [u, list] = await Promise.all([G.me(), G.allRepos()]);
          setGhUser(u);
          onConnectionChange(true);
          for (const r of list) {
            mergedMap.set(r.full_name.toLowerCase(), r);
          }
        } catch (err) {
          onNotify(err instanceof Error ? err.message : 'Key do GitHub inválida.', 'err');
          G.clearToken();
          onConnectionChange(false);
        }
      } else {
        setGhUser(null);
        onConnectionChange(false);
      }

      setRepos(Array.from(mergedMap.values()));
    } finally {
      setBusy('');
    }
  }, [user, onConnectionChange, onNotify]);

  useEffect(() => {
    void loadAccountAndRepos();
  }, [loadAccountAndRepos]);

  const loadDir = useCallback(async () => {
    if (!selectedRepo || !branch) return;
    setEntries(null);
    try {
      const d = await G.listDir(selectedRepo.full_name, branch, cwd);
      setEntries(
        d.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1)),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao listar arquivos.', 'err');
      setEntries([]);
    }
  }, [selectedRepo, branch, cwd, onNotify]);

  useEffect(() => {
    void loadDir();
  }, [loadDir]);

  useEffect(() => {
    setFabOpen(false);
    if (selectedRepo) {
      realtime.joinRoom(`repo:${selectedRepo.full_name}`);
    } else {
      realtime.joinRoom('global');
    }
  }, [selectedRepo]);

  // Sync top green bar refresh button
  useEffect(() => {
    if (refreshSignal === 0) return;
    if (selectedRepo) {
      void loadDir();
    } else {
      void loadAccountAndRepos();
    }
  }, [refreshSignal, selectedRepo, loadDir, loadAccountAndRepos]);

  // Sync top green header title + back action
  useEffect(() => {
    if (!onHeaderMetaChange) return;
    if (editingKey) {
      onHeaderMetaChange({
        subtitle: 'GitHub Key',
        onBack: () => setEditingKey(false),
      });
    } else if (selectedRepo && showHistory) {
      onHeaderMetaChange({
        subtitle: `${selectedRepo.name} · Commits`,
        onBack: () => setShowHistory(false),
      });
    } else if (selectedRepo && showPages) {
      onHeaderMetaChange({
        subtitle: `${selectedRepo.name} · Pages`,
        onBack: () => setShowPages(false),
      });
    } else if (selectedRepo) {
      onHeaderMetaChange({
        subtitle: selectedRepo.name,
        onBack: () => {
          if (cwd) setCwd(cwd.includes('/') ? cwd.slice(0, cwd.lastIndexOf('/')) : '');
          else setSelectedRepo(null);
        },
      });
    } else if (showSitesList) {
      onHeaderMetaChange({
        subtitle: 'Sites Hospedados',
        onBack: () => setShowSitesList(false),
      });
    } else {
      onHeaderMetaChange({
        subtitle: ghUser?.login || (user ? username : 'GitHub'),
        onBack: null,
      });
    }
  }, [editingKey, selectedRepo, showHistory, showPages, showSitesList, cwd, ghUser, user, username, onHeaderMetaChange]);

  const handleSaveKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const tok = tokenInput.trim();
    if (tok.length < 10) {
      onNotify('Informe um token pessoal válido do GitHub.', 'err');
      return;
    }
    setBusy('Validando GitHub Key...');
    const prev = G.getToken();
    G.setToken(tok);
    try {
      const u = await G.me();
      if (user) {
        await saveCloudGithubKey(user.uid, tok, u.login);
      }
      setGhUser(u);
      setTokenInput('');
      setEditingKey(false);
      onConnectionChange(true);
      await loadAccountAndRepos();
      onNotify(`Conectado ao GitHub como @${u.login}.`);
    } catch (err) {
      if (prev) G.setToken(prev);
      else G.clearToken();
      onNotify(err instanceof Error ? err.message : 'Key do GitHub inválida.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleDisconnectKey = async () => {
    setBusy('Removendo chave...');
    try {
      G.clearToken();
      if (user) await deleteCloudGithubKey(user.uid);
      setGhUser(null);
      onConnectionChange(false);
      setEditingKey(false);
      await loadAccountAndRepos();
      onNotify('GitHub Key desconectada.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao remover chave.', 'err');
    } finally {
      setBusy('');
    }
  };

  const openRepo = async (fullName: string, saveShortcut = true) => {
    setBusy(`Abrindo ${fullName}...`);
    try {
      const [info, brs] = await Promise.all([G.repoInfo(fullName), G.branches(fullName).catch(() => [])]);
      if (saveShortcut) {
        await rememberRepo(info);
        setRepos((prev) => {
          const list = prev ?? [];
          if (list.some((x) => x.full_name.toLowerCase() === info.full_name.toLowerCase())) return list;
          return [info, ...list];
        });
      }
      setSelectedRepo(info);
      setShowSitesList(false);
      setBranch(info.default_branch);
      setBranchList(brs.length ? brs.map((b) => b.name) : [info.default_branch]);
      setCwd('');
      setFileQuery('');
      setShowHistory(false);
      setShowPages(false);
      setSiteSlug(info.name.replace(/[^a-zA-Z0-9.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '') || 'meu-site');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Repositório inacessível.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleQuickOpenInput = async (rawInput: string) => {
    const trimmed = rawInput.trim();
    if (!trimmed) return;
    const repoRef = G.parseGithubRepoRef(trimmed);
    if (repoRef) {
      setQuickRepoInput('');
      await openRepo(repoRef, true);
      return;
    }
    const cleanUser = trimmed.replace(/^@/, '').replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
    if (/^[A-Za-z0-9_-]{1,39}$/.test(cleanUser)) {
      setBusy(`Carregando repositórios públicos de ${cleanUser}...`);
      try {
        const list = await G.userPublicRepos(cleanUser);
        if (!list.length) {
          onNotify(`Nenhum repositório público encontrado para ${cleanUser}.`, 'err');
          return;
        }
        setRepos((prev) => {
          const map = new Map<string, G.GithubRepo>((prev ?? []).map((r) => [r.full_name.toLowerCase(), r]));
          for (const r of list) map.set(r.full_name.toLowerCase(), r);
          return Array.from(map.values());
        });
        if (user) {
          for (const r of list.slice(0, 15)) {
            await rememberRepo(r);
          }
        } else {
          writeLocalSavedRepos(list.slice(0, 30));
        }
        setQuickRepoInput('');
        onNotify(`${list.length} repositório(s) de ${cleanUser} carregado(s)${user ? ' na sua conta Google' : ''}.`);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Usuário GitHub não encontrado.', 'err');
      } finally {
        setBusy('');
      }
      return;
    }
    onNotify('Informe um usuário (ex: kalidade-br) ou repositório (ex: kalidade-br/bodycam).', 'err');
  };

  const commitAndRefresh = async (msg: string, changes: G.RepoChange[], label = 'Enviando commit...') => {
    if (!selectedRepo) return;
    setBusy(label);
    try {
      const sha = await G.commitChanges(selectedRepo.full_name, branch, msg, changes, (d, t) => {
        setBusy(`Enviando ${d}/${t}...`);
        realtime.emitProgress(
          `repo:${selectedRepo.full_name}`,
          'commit',
          `Enviando ${d}/${t} para ${selectedRepo.full_name}`,
          Math.round((d / t) * 100),
        );
      });
      await loadDir();
      return sha;
    } finally {
      setBusy('');
    }
  };

  const handleOpenEntry = async (entry: G.GithubEntry) => {
    if (!selectedRepo) return;
    if (entry.type === 'dir') {
      setCwd(entry.path);
      setFileQuery('');
      return;
    }
    if (isTextFile(entry.name)) {
      setBusy(`Abrindo ${entry.name}...`);
      try {
        const bytes = await G.rawFile(selectedRepo.full_name, branch, entry.path);
        const text = new TextDecoder().decode(bytes);
        setEditingFile({ path: entry.path, content: text });
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Erro ao abrir arquivo.', 'err');
      } finally {
        setBusy('');
      }
      return;
    }
    setBusy(`Baixando ${entry.name}...`);
    try {
      const bytes = await G.rawFile(selectedRepo.full_name, branch, entry.path);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bytes as BlobPart]));
      a.download = entry.name;
      a.click();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao baixar arquivo.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleUploadFiles = async (fileList: FileList | null, preserveFolders: boolean) => {
    if (!fileList?.length || !selectedRepo) return;
    setBusy('Preparando upload...');
    try {
      const changes: G.RepoChange[] = [];
      for (const f of Array.from(fileList)) {
        if (f.size > G.MAX_GH_FILE) {
          onNotify(`Arquivo acima de 100 MB ignorado: ${f.name}`, 'err');
          continue;
        }
        const rel = preserveFolders && f.webkitRelativePath ? f.webkitRelativePath : f.name;
        const clean = G.cleanGhPath((cwd ? cwd + '/' : '') + rel);
        if (!clean) continue;
        changes.push({ path: clean, content: new Uint8Array(await f.arrayBuffer()) });
      }
      if (!changes.length) return;
      await commitAndRefresh(`Upload de ${changes.length} arquivo(s)`, changes);
      onNotify(`${changes.length} arquivo(s) enviados em 1 commit.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao enviar arquivos.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleExtractZipCommit = async (data: Uint8Array, destDir: string, stripRoot: boolean, msg: string) => {
    if (!selectedRepo) return;
    setBusy('Extraindo ZIP...');
    try {
      const extracted = G.extractZipEntries(data, stripRoot);
      if (!extracted.length) throw new Error('Nenhum arquivo válido dentro do ZIP.');
      const cleanDest = G.cleanGhPath(destDir) ?? '';
      const changes: G.RepoChange[] = extracted.map((it) => ({
        path: (cleanDest ? cleanDest + '/' : '') + it.path,
        content: it.bytes,
      }));
      await commitAndRefresh(msg, changes, `Commitando ${changes.length} arquivo(s) do ZIP...`);
      setModal(null);
      onNotify(`${changes.length} arquivo(s) extraídos e enviados em 1 commit.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Falha ao processar ZIP.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleCloneToArquivos = async () => {
    if (!selectedRepo) return;
    setBusy(`Clonando ${selectedRepo.full_name} para Arquivos...`);
    try {
      const tree = await G.repoFiles(selectedRepo.full_name, branch);
      if (!tree.length) throw new Error('Repositório vazio.');
      const limited = tree.slice(0, 120);
      const nodes: Array<{ path: string; kind: 'f' | 'd'; content: string }> = [];
      const seenDirs = new Set<string>();
      let skippedLarge = 0;

      for (let i = 0; i < limited.length; i++) {
        const blob = limited[i]!;
        setBusy(`Clonando ${i + 1}/${limited.length}: ${blob.path}`);
        if ((blob.size ?? 0) > 940000) {
          skippedLarge += 1;
          continue;
        }
        realtime.emitProgress(
          'global',
          'clone',
          `Clonando ${i + 1}/${limited.length} de ${selectedRepo.full_name}`,
          Math.round(((i + 1) / limited.length) * 100),
        );
        const bytes = await G.rawFile(selectedRepo.full_name, branch, blob.path);
        const content = bytesToContentString(blob.path, bytes);
        if (new TextEncoder().encode(content).length > 940000) {
          skippedLarge += 1;
          continue;
        }
        const fullPath = '/' + blob.path.replace(/^\/+/, '');
        const parts = fullPath.split('/').filter(Boolean);
        let cur = '';
        for (let p = 0; p < parts.length - 1; p++) {
          cur += '/' + parts[p];
          if (!seenDirs.has(cur)) {
            seenDirs.add(cur);
            nodes.push({ path: cur, kind: 'd', content: '' });
          }
        }
        nodes.push({
          path: fullPath,
          kind: 'f',
          content,
        });
      }

      let slug: string | undefined;
      try {
        slug = G.normalizeSiteSlug(selectedRepo.name);
      } catch {
        slug = undefined;
      }

      let created: CloudProject;
      if (user) {
        created = await createCloudProject({
          ownerId: user.uid,
          ownerUsername: username,
          name: selectedRepo.name,
          slug,
          description: selectedRepo.description || undefined,
          sourceRepo: selectedRepo.full_name,
          isPublic: !selectedRepo.private,
        });
        await upsertCloudFiles(created.id, user.uid, nodes);
      } else {
        created = {
          id: `local_${Date.now().toString(36)}`,
          ownerId: 'local',
          ownerUsername: 'local',
          name: selectedRepo.name,
          slug,
          sourceRepo: selectedRepo.full_name,
          isPublic: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        const existingLocal = JSON.parse(localStorage.getItem(LOCAL_PROJECTS_KEY) || '[]') as CloudProject[];
        localStorage.setItem(LOCAL_PROJECTS_KEY, JSON.stringify([created, ...existingLocal]));
        const localNodes: CloudFileNode[] = nodes.map((n) => ({
          id: pathToFileId(n.path),
          projectId: created.id,
          ownerId: 'local',
          path: n.path,
          kind: n.kind,
          content: n.content,
          size: new Blob([n.content]).size,
          updatedAt: new Date().toISOString(),
        }));
        writeLocalProjectFiles(created.id, localNodes);
      }

      const fileCount = nodes.filter((n) => n.kind === 'f').length;
      onNotify(
        skippedLarge > 0
          ? `Clonado em Arquivos (${fileCount} arquivos; ${skippedLarge} mídias grandes carregam direto do GitHub).`
          : `Repositório clonado em Arquivos (${fileCount} arquivos).`,
      );
      onClonedToArquivos(created);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Falha ao clonar para Arquivos.', 'err');
    } finally {
      setBusy('');
    }
  };

  const loadCommits = async () => {
    if (!selectedRepo) return;
    setShowHistory(true);
    setBusy('Carregando histórico...');
    try {
      const rows = await G.commitHistory(selectedRepo.full_name, branch);
      setCommits(rows);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao carregar commits.', 'err');
    } finally {
      setBusy('');
    }
  };

  const loadPages = async () => {
    setShowPages(true);
    if (!user) return;
    try {
      const list = await listUserSites(user.uid);
      setSites(list.filter((s) => !selectedRepo || s.repo === selectedRepo.full_name));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao listar sites.', 'err');
    }
  };

  const publishGithubDirect = async (targetRepo: G.GithubRepo, targetBranch: string, rawSlug: string, rawSourceDir = '') => {
    let slug = '';
    try {
      slug = G.normalizeSiteSlug(rawSlug);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Nome inválido.', 'err');
      return;
    }
    const started = Date.now();
    setBusy(`Publicando /${slug} direto do GitHub...`);
    try {
      const idToken = user ? await user.getIdToken() : undefined;
      const ghToken = G.getToken();
      const res = await fetch('/api/pages/publish-github', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
          ...(ghToken ? { 'X-GitHub-Token': ghToken } : {}),
        },
        body: JSON.stringify({
          slug,
          repo: targetRepo.full_name,
          branch: targetBranch,
          sourcePath: rawSourceDir.trim(),
        }),
      });
      const json = (await res.json()) as {
        url?: string;
        error?: string;
        sha?: string;
        branch?: string;
        sourcePath?: string;
        fileCount?: number;
        byteCount?: number;
      };
      if (!res.ok || !json.url) throw new Error(json.error || 'Erro ao publicar site.');

      if (user) {
        await saveStaticSiteRecord({
          slug,
          ownerId: user.uid,
          repo: targetRepo.full_name,
          branch: json.branch || targetBranch,
          sourcePath: json.sourcePath || '',
          lastCommitSha: json.sha || '',
          fileCount: json.fileCount ?? 0,
          byteCount: json.byteCount ?? 0,
          autoDeploy: true,
        });
        await recordDeploymentLog({
          slug,
          ownerId: user.uid,
          status: 'success',
          sha: json.sha || '',
          fileCount: json.fileCount ?? 0,
          byteCount: json.byteCount ?? 0,
          durationMs: Date.now() - started,
          message: `Publicado direto de ${targetRepo.full_name} (${json.fileCount ?? 0} arquivos)`,
        });
        const list = await listUserSites(user.uid);
        setSites(list);
      }

      onNotify(`Site publicado em ${window.location.origin}${json.url}`);
      setPreviewUrl(`${json.url}?t=${Date.now()}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Falha na publicação.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handlePublishPages = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRepo) return;
    await publishGithubDirect(selectedRepo, branch, siteSlug, siteSourcePath);
  };

  const filteredRepos = useMemo(() => {
    const q = repoQuery.trim().toLowerCase();
    return (repos ?? []).filter((r) => r.full_name.toLowerCase().includes(q));
  }, [repos, repoQuery]);

  // OPTIONAL KEY SETUP SCREEN (only when user explicitly clicks to configure/change Key)
  if (editingKey) {
    return (
      <section className="flex min-h-0 flex-1 flex-col bg-white dark:bg-[#141414]">
        <div className="flex shrink-0 items-center justify-between bg-[#2B6E30] px-4 py-1.5 font-mono text-xs text-white">
          <span>/github-key (opcional)</span>
        </div>
        <div className="mx-auto flex w-full max-w-lg flex-1 flex-col justify-center px-4 py-10">
          <div className="rounded-xl border border-neutral-200 bg-white p-7 dark:border-[#2C2C2C] dark:bg-[#1E1E1E]">
            <div className="mb-5 flex items-center gap-3">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-amber-100 text-[#E9BC48] dark:bg-[#2B2310]">
                <KeyRound className="h-5 w-5" />
              </div>
              <div>
                <h2 className="font-display text-lg font-semibold text-neutral-900 dark:text-white">
                  GitHub Key (opcional)
                </h2>
                <p className="text-xs text-neutral-500 dark:text-[#9E9E9E]">
                  Repositórios públicos funcionam sem key. Conecte uma key apenas para repositórios privados ou commits.
                </p>
              </div>
            </div>

            <form onSubmit={(e) => void handleSaveKey(e)}>
              <label htmlFor="gh-token-input" className="mb-1.5 block text-xs font-medium text-neutral-600 dark:text-[#CCCCCC]">
                Personal Access Token
              </label>
              <input
                id="gh-token-input"
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="ghp_... ou github_pat_..."
                autoFocus
                required
                className="mb-4 w-full rounded-lg border border-neutral-300 bg-white px-3.5 py-2.5 font-mono text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
              />
              <button
                type="submit"
                disabled={Boolean(busy)}
                className="w-full rounded-lg bg-[#388E3C] py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#43A047] disabled:opacity-50"
              >
                {busy || 'Conectar ao GitHub'}
              </button>
            </form>

            <div className="mt-4 flex items-center justify-between text-xs text-neutral-500 dark:text-[#9E9E9E]">
              <span>
                {user
                  ? 'A key é salva na sua conta Google Cloud Firestore.'
                  : 'Entre com Google para salvar sua key na nuvem.'}
              </span>
              <button
                type="button"
                onClick={() => setEditingKey(false)}
                className="font-medium text-[#4CAF50] hover:underline"
              >
                Voltar
              </button>
            </div>
            {connected && (
              <button
                type="button"
                onClick={() => void handleDisconnectKey()}
                className="mt-4 w-full rounded-lg border border-red-500/30 py-2 text-xs font-medium text-red-500 hover:bg-red-500/10"
              >
                Remover key salva
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }

  // LIVE HOSTED PREVIEW MODAL (works from Repo List, Repo Explorer, Pages, and Meus Sites)
  if (previewUrl) {
    return (
      <div className="fixed inset-0 z-50 flex flex-col bg-[#141414]">
        <header className="flex shrink-0 items-center justify-between gap-2 bg-[#388E3C] px-3 py-2 text-white sm:gap-4 sm:px-4 sm:py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
            <button
              type="button"
              onClick={() => setPreviewUrl(null)}
              className="shrink-0 whitespace-nowrap rounded-lg bg-white/15 px-3 py-1.5 text-xs font-semibold hover:bg-white/25"
            >
              Fechar
            </button>
            <span className="truncate font-mono text-xs text-white/90">{previewUrl.split('?')[0]}</span>
          </div>
          <a
            href={previewUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#1B5E20] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#144A18]"
          >
            <ExternalLink className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden sm:inline">Abrir em nova aba</span>
            <span className="sm:hidden">Abrir</span>
          </a>
        </header>
        <iframe
          src={previewUrl}
          title="Preview do site hospedado"
          className="h-full w-full flex-1 bg-white"
        />
      </div>
    );
  }

  // COMMIT HISTORY VIEW
  if (selectedRepo && showHistory) {
    return (
      <section className="flex min-h-0 flex-1 flex-col bg-white dark:bg-[#141414]">
        <div className="flex shrink-0 items-center justify-between gap-2 bg-[#2B6E30] px-4 py-1.5 text-xs text-white">
          <span className="truncate font-mono">
            /{selectedRepo.full_name} ({branch}) · Commits
          </span>
          <button type="button" onClick={() => setShowHistory(false)} className="shrink-0 hover:underline">
            Voltar aos arquivos
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {commits.length === 0 ? (
            <div className="p-10 text-center text-sm text-neutral-500 dark:text-[#888888]">
              {busy || 'Nenhum commit nesta branch.'}
            </div>
          ) : (
            commits.map((c, idx) => (
              <div
                key={c.sha}
                className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 px-4 py-3 hover:bg-neutral-50 dark:border-[#222222] dark:hover:bg-[#1C1C1C]"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[15px] font-medium text-neutral-900 dark:text-[#F1F1F1]">
                    {c.commit.message.split('\n')[0]}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-neutral-500 tabular-nums dark:text-[#888888]">
                    <span>{c.commit.author?.name || '—'}</span>
                    <span>{formatDateTime(c.commit.author?.date)}</span>
                    <code className="font-mono">{c.sha.slice(0, 7)}</code>
                    {idx === 0 && <span className="text-[#4CAF50]">Atual</span>}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <a
                    href={c.html_url}
                    target="_blank"
                    rel="noreferrer"
                    className="rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:border-[#3A3A3A] dark:text-[#CCCCCC] dark:hover:bg-[#2A2A2A]"
                  >
                    Ver no GitHub
                  </a>
                  {idx > 0 && selectedRepo.permissions?.push !== false && (
                    <button
                      type="button"
                      disabled={Boolean(busy)}
                      onClick={() => {
                        void (async () => {
                          setBusy('Restaurando versão...');
                          try {
                            await G.restoreCommit(selectedRepo.full_name, branch, c.sha);
                            onNotify(`Versão ${c.sha.slice(0, 7)} restaurada em um novo commit.`);
                            await loadCommits();
                            await loadDir();
                          } catch (err) {
                            onNotify(err instanceof Error ? err.message : 'Erro ao restaurar.', 'err');
                          } finally {
                            setBusy('');
                          }
                        })();
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#388E3C] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#43A047] disabled:opacity-50"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Restaurar
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    );
  }

  // GIT X PAGES VIEW
  if (selectedRepo && showPages) {
    return (
      <section className="flex min-h-0 flex-1 flex-col bg-white dark:bg-[#141414]">
        <div className="flex shrink-0 items-center justify-between gap-2 bg-[#2B6E30] px-4 py-1.5 text-xs text-white">
          <span className="truncate font-mono">
            /{selectedRepo.full_name} ({branch}) · Git X Pages
          </span>
          <button type="button" onClick={() => setShowPages(false)} className="shrink-0 hover:underline">
            Voltar aos arquivos
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
          <div className="mx-auto max-w-4xl">
            <form
              onSubmit={(e) => void handlePublishPages(e)}
              className="mb-6 rounded-xl border border-neutral-200 bg-neutral-50 p-5 dark:border-[#2C2C2C] dark:bg-[#1E1E1E]"
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-[#9E9E9E]">
                    Link do site (apenas letras, números, pontos e traços)
                  </label>
                  <div className="flex items-center overflow-hidden rounded-lg border border-neutral-300 bg-white focus-within:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414]">
                    <span className="max-w-[45%] truncate border-r border-neutral-200 bg-neutral-50 px-3 py-2 font-mono text-xs text-neutral-500 dark:border-[#2C2C2C] dark:bg-[#1B1B1B] dark:text-[#8E8E8E]">
                      {typeof window !== 'undefined' ? `${window.location.host}/` : '/'}
                    </span>
                    <input
                      value={siteSlug}
                      onChange={(e) => setSiteSlug(e.target.value.replace(/[^a-zA-Z0-9.-]/g, ''))}
                      placeholder="nome-do-site"
                      required
                      className="min-w-0 flex-1 bg-transparent px-3 py-2 font-mono text-sm text-neutral-900 outline-none dark:text-white"
                    />
                  </div>
                </div>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-[#9E9E9E]">
                    Pasta de origem (vazio = auto-detectar dist/build/raiz)
                  </label>
                  <input
                    value={siteSourcePath}
                    onChange={(e) => setSiteSourcePath(e.target.value)}
                    placeholder="dist"
                    className="w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                  />
                </div>
              </div>
              <div className="mt-4 flex items-center justify-between gap-3">
                <span className="text-xs text-neutral-500 dark:text-[#9E9E9E]">
                  {busy || 'Serve instantaneamente via servidor Express e sincroniza via WebSocket.'}
                </span>
                <button
                  type="submit"
                  disabled={Boolean(busy)}
                  className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-[#388E3C] px-4 py-2 text-xs font-semibold text-white hover:bg-[#43A047] disabled:opacity-50"
                >
                  <Rocket className="h-3.5 w-3.5" />
                  Publicar Site
                </button>
              </div>
            </form>

            {sites.length > 0 && (
              <div className="overflow-hidden rounded-xl border border-neutral-200 bg-white dark:border-[#2C2C2C] dark:bg-[#1E1E1E]">
                <div className="border-b border-neutral-200 px-4 py-3 text-xs font-semibold text-neutral-500 dark:border-[#2B2B2B] dark:text-[#9E9E9E]">
                  Sites publicados deste repositório
                </div>
                {sites.map((s) => (
                  <div key={s.slug} className="border-b border-neutral-200 px-4 py-3.5 last:border-b-0 dark:border-[#262626]">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <div className="font-mono font-medium text-neutral-900 dark:text-white">/{s.slug}</div>
                        <div className="flex items-center gap-2 text-xs text-neutral-500 tabular-nums dark:text-[#888888]">
                          <span>{s.branch}</span>
                          <span>{s.fileCount ?? 0} arquivos</span>
                          <span>{formatBytes(s.byteCount ?? 0)}</span>
                          {s.lastCommitSha && <code className="font-mono">{s.lastCommitSha.slice(0, 7)}</code>}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            if (expandedSite === s.slug) {
                              setExpandedSite(null);
                              return;
                            }
                            setExpandedSite(s.slug);
                            void listSiteDeployments(s.slug).then((rows) =>
                              setSiteLogs((prev) => ({ ...prev, [s.slug]: rows })),
                            );
                          }}
                          className="rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:border-[#3A3A3A] dark:text-[#CCCCCC] dark:hover:bg-[#2A2A2A]"
                        >
                          Logs
                        </button>
                        <a
                          href={`/${encodeURIComponent(s.slug)}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 rounded-lg bg-[#388E3C] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#43A047]"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          Abrir
                        </a>
                        <button
                          type="button"
                          aria-label={`Excluir site ${s.slug}`}
                          onClick={() => {
                            void deleteStaticSiteRecord(s.slug).then(() => {
                              setSites((prev) => prev.filter((x) => x.slug !== s.slug));
                              onNotify('Site removido.');
                            });
                          }}
                          className="rounded-lg p-1.5 text-red-500 hover:bg-red-500/10"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                    {expandedSite === s.slug && (
                      <div className="mt-3 space-y-1.5 border-t border-neutral-200 pt-3 text-xs text-neutral-500 dark:border-[#2B2B2B] dark:text-[#888888]">
                        {(siteLogs[s.slug] ?? []).map((log) => (
                          <div key={log.id} className="flex items-center justify-between gap-2 tabular-nums">
                            <span className="truncate">{log.message}</span>
                            <span>{formatDateTime(log.createdAt)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>
    );
  }

  // REPO EXPLORER VIEW
  if (selectedRepo) {
    const canWrite = connected && selectedRepo.permissions?.push !== false;
    const segments = cwd ? cwd.split('/') : [];
    const filtered = (entries ?? []).filter((e) =>
      e.name.toLowerCase().includes(fileQuery.trim().toLowerCase()),
    );

    return (
      <section className="relative flex min-h-0 flex-1 flex-col">
        {/* ZArchiver Dark Green Path Sub-Bar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 bg-[#2B6E30] px-3 py-2 text-xs text-white sm:px-4">
          <nav aria-label="Caminho no repositório" className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5 font-mono">
            <button type="button" onClick={() => setSelectedRepo(null)} className="hover:underline">
              /
            </button>
            <button type="button" onClick={() => setCwd('')} className="truncate hover:underline">
              {selectedRepo.name}
            </button>
            {segments.map((seg, idx) => {
              const target = segments.slice(0, idx + 1).join('/');
              return (
                <span key={target} className="flex items-center">
                  <span>/</span>
                  <button type="button" onClick={() => setCwd(target)} className="hover:underline">
                    {seg}
                  </button>
                </span>
              );
            })}
          </nav>

          <div className="flex w-full flex-wrap items-center gap-1.5 sm:w-auto sm:shrink-0 sm:gap-2">
            <select
              value={branch}
              onChange={(e) => {
                setBranch(e.target.value);
                setCwd('');
              }}
              aria-label="Branch ativa"
              className="min-h-[32px] max-w-[130px] truncate rounded bg-black/25 px-2 py-1 font-mono text-xs text-white outline-none"
            >
              {branchList.map((b) => (
                <option key={b} value={b} className="bg-[#1E1E1E] text-white">
                  {b}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => void publishGithubDirect(selectedRepo, branch, siteSlug || selectedRepo.name)}
              className="inline-flex min-h-[32px] items-center gap-1 whitespace-nowrap rounded bg-[#1B5E20] px-2.5 py-1 text-xs font-semibold text-white hover:bg-[#144A18] disabled:opacity-50"
            >
              <Play className="h-3 w-3 shrink-0" />
              Hospedar
            </button>
            <button
              type="button"
              onClick={() => void loadPages()}
              className="inline-flex min-h-[32px] items-center gap-1 whitespace-nowrap rounded bg-white/15 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/25"
            >
              <Rocket className="h-3 w-3 shrink-0" />
              Pages
            </button>
            <button
              type="button"
              onClick={() => void handleCloneToArquivos()}
              className="inline-flex min-h-[32px] items-center gap-1 whitespace-nowrap rounded bg-white/15 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/25"
            >
              <FolderGit2 className="h-3 w-3 shrink-0" />
              Clonar
            </button>
            <button
              type="button"
              onClick={() => void loadCommits()}
              className="inline-flex min-h-[32px] items-center gap-1 whitespace-nowrap rounded bg-white/15 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/25"
            >
              <History className="h-3 w-3 shrink-0" />
              Commits
            </button>
          </div>
        </div>

        {/* ZArchiver Edge-to-Edge Search Bar */}
        <div className="flex shrink-0 items-center gap-2.5 border-b border-neutral-200 bg-neutral-100 px-4 py-2.5 dark:border-[#2E2E2E] dark:bg-[#242424]">
          <Search className="h-4 w-4 shrink-0 text-neutral-400 dark:text-[#8E8E8E]" />
          <input
            value={fileQuery}
            onChange={(e) => setFileQuery(e.target.value)}
            placeholder="Buscar..."
            className="min-w-0 flex-1 bg-transparent text-sm text-neutral-900 placeholder-neutral-400 outline-none dark:text-[#ECECEC] dark:placeholder-[#8E8E8E]"
          />
          {fileQuery && (
            <button
              type="button"
              onClick={() => setFileQuery('')}
              aria-label="Limpar busca"
              className="text-neutral-400 hover:text-neutral-700 dark:hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void handleUploadFiles(e.target.files, false);
            e.target.value = '';
          }}
        />
        <input
          ref={folderInputRef}
          type="file"
          multiple
          hidden
          {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
          onChange={(e) => {
            void handleUploadFiles(e.target.files, true);
            e.target.value = '';
          }}
        />
        <input
          ref={zipInputRef}
          type="file"
          accept=".zip,application/zip"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) {
              setValA(cwd);
              setValB(`Upload de ${f.name} (extraído)`);
              setFlagA(true);
              setModal({ type: 'zipUpload', file: f });
            }
          }}
        />

        {busy && (
          <div className="shrink-0 border-b border-[#388E3C]/30 bg-[#388E3C]/10 px-4 py-2 text-xs font-medium text-[#2E7D32] dark:text-[#81C784]">
            {busy}
          </div>
        )}

        {/* ZArchiver Full-Bleed Repo Entries List */}
        <div className="min-h-0 flex-1 overflow-y-auto bg-white pb-24 dark:bg-[#141414]">
          {cwd ? (
            <button
              type="button"
              onClick={() => setCwd(cwd.includes('/') ? cwd.slice(0, cwd.lastIndexOf('/')) : '')}
              className="flex w-full items-center gap-3.5 border-b border-neutral-200 px-4 py-3 text-left transition-colors hover:bg-neutral-50 dark:border-[#222222] dark:hover:bg-[#1C1C1C]"
            >
              <ZFolderTile />
              <div className="min-w-0 flex-1">
                <div className="font-mono text-[15px] font-semibold text-neutral-900 dark:text-[#F1F1F1]">..</div>
                <div className="text-xs text-neutral-500 dark:text-[#888888]">Pasta superior</div>
              </div>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setSelectedRepo(null)}
              className="flex w-full items-center gap-3.5 border-b border-neutral-200 px-4 py-3 text-left transition-colors hover:bg-neutral-50 dark:border-[#222222] dark:hover:bg-[#1C1C1C]"
            >
              <ZFolderTile />
              <div className="min-w-0 flex-1">
                <div className="font-mono text-[15px] font-semibold text-neutral-900 dark:text-[#F1F1F1]">..</div>
                <div className="text-xs text-neutral-500 dark:text-[#888888]">Voltar aos repositórios</div>
              </div>
            </button>
          )}

          {entries === null ? (
            <div className="p-10 text-center text-sm text-neutral-500 dark:text-[#888888]">
              Carregando repositório...
            </div>
          ) : filtered.length === 0 ? (
            <div className="p-12 text-center text-sm text-neutral-500 dark:text-[#888888]">
              Pasta vazia nesta branch.
            </div>
          ) : (
            filtered.map((entry) => (
              <div
                key={entry.path}
                onClick={() => void handleOpenEntry(entry)}
                className="flex cursor-pointer items-center gap-3.5 border-b border-neutral-200 px-4 py-3 transition-colors hover:bg-neutral-50 dark:border-[#222222] dark:hover:bg-[#1C1C1C]"
              >
                {entry.type === 'dir' ? <ZFolderTile /> : <ZFileTile name={entry.name} />}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[15px] font-semibold text-neutral-900 dark:text-[#F1F1F1]">
                    {entry.type === 'dir' ? `/${entry.name}` : entry.name}
                  </div>
                  <div className="mt-0.5 text-xs text-neutral-500 tabular-nums dark:text-[#888888]">
                    {entry.type === 'dir' ? 'Pasta' : formatBytes(entry.size ?? 0)}
                  </div>
                </div>
                <button
                  type="button"
                  aria-label={`Ações para ${entry.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenuEntry(entry);
                  }}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-neutral-400 hover:bg-neutral-200/70 hover:text-neutral-700 dark:text-[#9E9E9E] dark:hover:bg-[#2A2A2A] dark:hover:text-white"
                >
                  <MoreVertical className="h-4 w-4" />
                </button>
              </div>
            ))
          )}
        </div>

        {/* ZArchiver Floating '+' Button inside Repo */}
        {fabOpen && (
          <div className="fixed inset-0 z-20 bg-black/40" onClick={() => setFabOpen(false)} />
        )}
        <div className="fixed bottom-5 right-5 z-30 flex flex-col items-end gap-2.5">
          {fabOpen && (
            <div className="min-w-[220px] overflow-hidden rounded-xl border border-neutral-200 bg-white p-1.5 shadow-2xl dark:border-[#2F2F2F] dark:bg-[#1E1E1E]">
              <button
                type="button"
                onClick={() => {
                  setFabOpen(false);
                  void handleCloneToArquivos();
                }}
                className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm font-medium text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
              >
                <FolderGit2 className="h-4 w-4 text-[#4CAF50]" />
                Clonar para Arquivos
              </button>
              <button
                type="button"
                onClick={() => {
                  setFabOpen(false);
                  void loadPages();
                }}
                className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
              >
                <Rocket className="h-4 w-4 text-[#4CAF50]" />
                Git X Pages
              </button>
              <button
                type="button"
                onClick={() => {
                  setFabOpen(false);
                  void loadCommits();
                }}
                className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
              >
                <History className="h-4 w-4 text-sky-400" />
                Histórico de Commits
              </button>
              {canWrite && (
                <>
                  <div className="my-1 border-t border-neutral-200 dark:border-[#2B2B2B]" />
                  <button
                    type="button"
                    onClick={() => {
                      setFabOpen(false);
                      setValA('');
                      setModal({ type: 'newFile' });
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
                  >
                    <FilePlus2 className="h-4 w-4 text-[#4CAF50]" />
                    Novo arquivo
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFabOpen(false);
                      setValA('');
                      setModal({ type: 'newFolder' });
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
                  >
                    <FolderPlus className="h-4 w-4 text-[#E9BC48]" />
                    Nova pasta
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFabOpen(false);
                      fileInputRef.current?.click();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
                  >
                    <Upload className="h-4 w-4 text-sky-400" />
                    Enviar arquivos
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFabOpen(false);
                      folderInputRef.current?.click();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
                  >
                    <FolderUp className="h-4 w-4 text-sky-400" />
                    Enviar pasta
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFabOpen(false);
                      zipInputRef.current?.click();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
                  >
                    <Archive className="h-4 w-4 text-[#E9BC48]" />
                    Extrair ZIP aqui
                  </button>
                </>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={() => setFabOpen((o) => !o)}
            aria-label="Ações no repositório"
            className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#388E3C] text-white shadow-xl transition-transform hover:bg-[#43A047] active:scale-95"
          >
            {fabOpen ? <X className="h-6 w-6" /> : <Plus className="h-6 w-6" />}
          </button>
        </div>

        {/* Entry Context Menu */}
        {menuEntry && (
          <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/60 p-4 sm:items-center" onClick={() => setMenuEntry(null)}>
            <div className="w-full max-w-sm rounded-xl border border-neutral-200 bg-white p-2 dark:border-[#2F2F2F] dark:bg-[#1E1E1E]" onClick={(e) => e.stopPropagation()}>
              <div className="border-b border-neutral-100 px-3 py-2.5 text-sm font-semibold text-neutral-900 dark:border-[#2B2B2B] dark:text-white">
                {menuEntry.name}
              </div>
              <div className="flex flex-col py-1 text-sm">
                <button
                  type="button"
                  className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                  onClick={() => {
                    const target = menuEntry;
                    setMenuEntry(null);
                    void (async () => {
                      setBusy(`Baixando ${target.name}...`);
                      try {
                        let blob: Blob;
                        let filename = target.name;
                        if (target.type === 'file') {
                          const bytes = await G.rawFile(selectedRepo.full_name, branch, target.path);
                          blob = new Blob([bytes as BlobPart]);
                        } else {
                          const all = G.filesUnder(await G.repoFiles(selectedRepo.full_name, branch), target.path);
                          const packed: Array<{ path: string; bytes: Uint8Array }> = [];
                          for (let i = 0; i < all.length; i++) {
                            setBusy(`Compactando ${i + 1}/${all.length}...`);
                            packed.push({
                              path: all[i]!.path.slice(target.path.length + 1),
                              bytes: await G.rawFile(selectedRepo.full_name, branch, all[i]!.path),
                            });
                          }
                          blob = new Blob([G.packZipEntries(packed) as BlobPart], { type: 'application/zip' });
                          filename += '.zip';
                        }
                        const a = document.createElement('a');
                        a.href = URL.createObjectURL(blob);
                        a.download = filename;
                        a.click();
                      } catch (err) {
                        onNotify(err instanceof Error ? err.message : 'Erro ao baixar.', 'err');
                      } finally {
                        setBusy('');
                      }
                    })();
                  }}
                >
                  <Download className="h-4 w-4" /> Baixar {menuEntry.type === 'dir' ? '(ZIP)' : ''}
                </button>
                {canWrite && menuEntry.type === 'file' && menuEntry.name.toLowerCase().endsWith('.zip') && (
                  <button
                    type="button"
                    className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                    onClick={() => {
                      setValA(cwd);
                      setValB(`Extrai ${menuEntry.name}`);
                      setFlagA(true);
                      setModal({ type: 'zipUpload', existingPath: menuEntry.path });
                      setMenuEntry(null);
                    }}
                  >
                    <Archive className="h-4 w-4" /> Extrair ZIP aqui
                  </button>
                )}
                {canWrite && (
                  <>
                    <button
                      type="button"
                      className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                      onClick={() => {
                        setValA(menuEntry.path);
                        setValB('');
                        setModal({ type: 'rename', entry: menuEntry });
                        setMenuEntry(null);
                      }}
                    >
                      <Pencil className="h-4 w-4" /> Renomear / Mover
                    </button>
                    <button
                      type="button"
                      className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                      onClick={() => {
                        setValB('');
                        setModal({ type: 'deleteEntry', entry: menuEntry });
                        setMenuEntry(null);
                      }}
                    >
                      <Trash2 className="h-4 w-4" /> Excluir
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Code Editor */}
        {editingFile && (
          <CodeEditorModal
            filePath={editingFile.path}
            initialContent={editingFile.content}
            mode="github"
            canWrite={canWrite}
            saving={savingEditor}
            onClose={() => setEditingFile(null)}
            onSave={async (newContent, commitMessage) => {
              setSavingEditor(true);
              try {
                await commitAndRefresh(commitMessage || `Atualiza ${editingFile.path}`, [
                  { path: editingFile.path, content: newContent },
                ]);
                setEditingFile(null);
                onNotify('Commit salvo no GitHub.');
              } finally {
                setSavingEditor(false);
              }
            }}
          />
        )}

        {/* Repo Modals */}
        {modal && (
          <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4" onClick={() => setModal(null)}>
            <form
              className="w-full max-w-md rounded-xl border border-neutral-200 bg-white p-6 dark:border-[#2F2F2F] dark:bg-[#1E1E1E]"
              onClick={(e) => e.stopPropagation()}
              onSubmit={(e) => {
                e.preventDefault();
                if (modal.type === 'newFile') {
                  const clean = G.cleanGhPath((cwd ? cwd + '/' : '') + valA.trim());
                  if (!clean) return;
                  setModal(null);
                  setEditingFile({ path: clean, content: '' });
                } else if (modal.type === 'newFolder') {
                  const clean = G.cleanGhPath((cwd ? cwd + '/' : '') + valA.trim() + '/.gitkeep');
                  if (!clean) return;
                  setModal(null);
                  void commitAndRefresh(`Cria pasta ${valA.trim()}`, [{ path: clean, content: '' }]).then(() =>
                    onNotify('Pasta criada no GitHub.'),
                  );
                } else if (modal.type === 'rename') {
                  const oldPath = modal.entry.path;
                  const newPath = G.cleanGhPath(valA);
                  if (!newPath || newPath === oldPath) return;
                  setModal(null);
                  void (async () => {
                    setBusy('Movendo arquivos...');
                    try {
                      const tree = await G.repoFiles(selectedRepo.full_name, branch);
                      const src = G.filesUnder(tree, oldPath);
                      const changes: G.RepoChange[] = [];
                      for (const item of src) {
                        changes.push({ path: item.path, delete: true });
                        changes.push({
                          path: newPath + item.path.slice(oldPath.length),
                          sha: item.sha,
                          mode: item.mode,
                        });
                      }
                      await commitAndRefresh(valB || `Move ${oldPath} para ${newPath}`, changes);
                      onNotify('Renomeado em 1 commit.');
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : 'Erro ao mover.', 'err');
                    } finally {
                      setBusy('');
                    }
                  })();
                } else if (modal.type === 'deleteEntry') {
                  const target = modal.entry;
                  setModal(null);
                  void (async () => {
                    setBusy('Excluindo...');
                    try {
                      const tree = await G.repoFiles(selectedRepo.full_name, branch);
                      const src = G.filesUnder(tree, target.path);
                      await commitAndRefresh(
                        valB || `Remove ${target.path}`,
                        src.map((item) => ({ path: item.path, delete: true })),
                      );
                      onNotify(`${src.length} arquivo(s) removidos.`);
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : 'Erro ao excluir.', 'err');
                    } finally {
                      setBusy('');
                    }
                  })();
                } else if (modal.type === 'zipUpload') {
                  void (async () => {
                    try {
                      const bytes = modal.file
                        ? new Uint8Array(await modal.file.arrayBuffer())
                        : await G.rawFile(selectedRepo.full_name, branch, modal.existingPath!);
                      await handleExtractZipCommit(bytes, valA, flagA, valB || 'Extrai ZIP');
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : 'Erro ao ler ZIP.', 'err');
                    }
                  })();
                }
              }}
            >
              <h3 className="mb-3 text-base font-semibold text-neutral-900 dark:text-white">
                {modal.type === 'newFile' && 'Novo arquivo no GitHub'}
                {modal.type === 'newFolder' && 'Nova pasta no GitHub'}
                {modal.type === 'rename' && `Renomear / Mover ${modal.entry.name}`}
                {modal.type === 'deleteEntry' && `Excluir ${modal.entry.name}?`}
                {modal.type === 'zipUpload' && 'Extrair ZIP em 1 commit'}
              </h3>

              {modal.type === 'newFile' || modal.type === 'newFolder' ? (
                <input
                  autoFocus
                  value={valA}
                  onChange={(e) => setValA(e.target.value)}
                  placeholder={modal.type === 'newFolder' ? 'nova-pasta' : 'index.html'}
                  required
                  className="mb-5 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2.5 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                />
              ) : modal.type === 'rename' ? (
                <>
                  <label className="mb-1 block text-xs text-neutral-500 dark:text-[#9E9E9E]">Novo caminho</label>
                  <input
                    autoFocus
                    value={valA}
                    onChange={(e) => setValA(e.target.value)}
                    required
                    className="mb-3 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                  />
                  <input
                    value={valB}
                    onChange={(e) => setValB(e.target.value)}
                    placeholder="Mensagem do commit (opcional)"
                    className="mb-5 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                  />
                </>
              ) : modal.type === 'deleteEntry' ? (
                <>
                  <p className="mb-3 text-sm text-neutral-600 dark:text-[#9E9E9E]">
                    {modal.entry.type === 'dir' ? 'Todos os arquivos dentro desta pasta serão removidos.' : 'O arquivo será removido em 1 commit.'}
                  </p>
                  <input
                    value={valB}
                    onChange={(e) => setValB(e.target.value)}
                    placeholder="Mensagem do commit (opcional)"
                    className="mb-5 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                  />
                </>
              ) : modal.type === 'zipUpload' ? (
                <>
                  <label className="mb-1 block text-xs text-neutral-500 dark:text-[#9E9E9E]">Pasta de destino</label>
                  <input
                    value={valA}
                    onChange={(e) => setValA(e.target.value)}
                    placeholder="raiz (deixe vazio)"
                    className="mb-3 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                  />
                  <label className="mb-3 flex items-center gap-2 text-xs text-neutral-700 dark:text-[#CCCCCC]">
                    <input
                      type="checkbox"
                      checked={flagA}
                      onChange={(e) => setFlagA(e.target.checked)}
                      className="h-4 w-4 accent-[#388E3C]"
                    />
                    Remover pasta raiz única do ZIP
                  </label>
                  <input
                    value={valB}
                    onChange={(e) => setValB(e.target.value)}
                    placeholder="Mensagem do commit"
                    className="mb-5 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                  />
                </>
              ) : null}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setModal(null)}
                  className="rounded-lg border border-neutral-300 px-4 py-2 text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:border-[#3A3A3A] dark:text-[#CCCCCC] dark:hover:bg-[#2A2A2A]"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className={`rounded-lg px-4 py-2 text-xs font-semibold text-white ${
                    modal.type === 'deleteEntry' ? 'bg-red-600 hover:bg-red-500' : 'bg-[#388E3C] hover:bg-[#43A047]'
                  }`}
                >
                  Confirmar
                </button>
              </div>
            </form>
          </div>
        )}
      </section>
    );
  }

  // HOSTED SITES VIEW (Google Account persisted links)
  if (showSitesList) {
    return (
      <section className="flex min-h-0 flex-1 flex-col bg-white dark:bg-[#141414]">
        <div className="flex shrink-0 items-center justify-between gap-2 bg-[#2B6E30] px-4 py-1.5 text-xs text-white">
          <span className="font-mono">/sites-hospedados</span>
          <button type="button" onClick={() => setShowSitesList(false)} className="hover:underline">
            Voltar aos repositórios
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {sites.length === 0 ? (
            <div className="p-12 text-center text-sm text-neutral-500 dark:text-[#888888]">
              {user
                ? 'Nenhum site publicado ainda. Abra qualquer repositório e clique em Hospedar.'
                : 'Entre com sua conta Google para salvar e gerenciar seus sites publicados.'}
            </div>
          ) : (
            sites.map((s) => (
              <div
                key={s.slug}
                className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 px-4 py-3.5 hover:bg-neutral-50 dark:border-[#222222] dark:hover:bg-[#1C1C1C]"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-[15px] font-semibold text-neutral-900 dark:text-[#F1F1F1]">
                    /{s.slug}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-neutral-500 tabular-nums dark:text-[#888888]">
                    <span>{s.repo}</span>
                    <span>{s.branch}</span>
                    <span>{s.fileCount ?? 0} arquivos</span>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      void publishGithubDirect(
                        {
                          id: 0,
                          name: s.repo.split('/')[1] || s.slug,
                          full_name: s.repo,
                          private: false,
                          description: null,
                          default_branch: s.branch || 'main',
                          html_url: `https://github.com/${s.repo}`,
                          updated_at: '',
                          language: null,
                        },
                        s.branch || 'main',
                        s.slug,
                        s.sourcePath || '',
                      )
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#388E3C] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#43A047]"
                  >
                    <Play className="h-3.5 w-3.5" />
                    Abrir
                  </button>
                  <button
                    type="button"
                    aria-label={`Excluir site ${s.slug}`}
                    onClick={() => {
                      void deleteStaticSiteRecord(s.slug).then(() => {
                        setSites((prev) => prev.filter((x) => x.slug !== s.slug));
                        onNotify('Site removido.');
                      });
                    }}
                    className="rounded-lg p-1.5 text-red-500 hover:bg-red-500/10"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    );
  }

  // REPO LIST VIEW (matches attached ZArchiver screenshot directly, zero key required)
  return (
    <section className="relative flex min-h-0 flex-1 flex-col">
      {/* ZArchiver Dark Green Path Bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 bg-[#2B6E30] px-3 py-2 text-xs text-white sm:px-4">
        <span className="font-mono">/</span>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {user && (
            <button
              type="button"
              onClick={() => setShowSitesList(true)}
              className="inline-flex min-h-[30px] items-center gap-1 whitespace-nowrap font-medium text-white/95 hover:text-white hover:underline"
            >
              <Globe className="h-3.5 w-3.5 shrink-0" />
              Meus Sites ({sites.length})
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setValA('');
              setFlagA(connected);
              setModal({ type: 'importRepo' });
            }}
            className="inline-flex min-h-[30px] items-center whitespace-nowrap font-medium text-white/95 hover:text-white hover:underline"
          >
            Importar
          </button>
          <button
            type="button"
            onClick={() => setEditingKey(true)}
            className="inline-flex min-h-[30px] items-center whitespace-nowrap font-medium text-white/95 hover:text-white hover:underline"
          >
            {connected ? 'Trocar Key' : 'Key (opcional)'}
          </button>
        </div>
      </div>

      {/* Quick Load Any Public GitHub User / Repo Bar (Zero Key Needed) */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleQuickOpenInput(quickRepoInput);
        }}
        className="flex shrink-0 items-center gap-2 border-b border-neutral-200 bg-neutral-50 px-3 py-2 sm:px-4 dark:border-[#2E2E2E] dark:bg-[#1B1B1B]"
      >
        <input
          value={quickRepoInput}
          onChange={(e) => setQuickRepoInput(e.target.value)}
          placeholder="Usuário ou repo (ex: kalidade-br/bodycam)"
          className="min-w-0 flex-1 bg-transparent text-xs text-neutral-900 placeholder-neutral-400 outline-none sm:text-sm dark:text-[#ECECEC] dark:placeholder-[#7A7A7A]"
        />
        <button
          type="submit"
          disabled={Boolean(busy) || !quickRepoInput.trim()}
          className="min-h-[34px] shrink-0 rounded bg-[#388E3C] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#43A047] disabled:opacity-40"
        >
          Abrir
        </button>
      </form>

      {/* ZArchiver Edge-to-Edge Search Bar */}
      <div className="flex shrink-0 items-center gap-2.5 border-b border-neutral-200 bg-neutral-100 px-4 py-2.5 dark:border-[#2E2E2E] dark:bg-[#242424]">
        <Search className="h-4 w-4 shrink-0 text-neutral-400 dark:text-[#8E8E8E]" />
        <input
          value={repoQuery}
          onChange={(e) => setRepoQuery(e.target.value)}
          placeholder="Buscar..."
          className="min-w-0 flex-1 bg-transparent text-sm text-neutral-900 placeholder-neutral-400 outline-none dark:text-[#ECECEC] dark:placeholder-[#8E8E8E]"
        />
        {repoQuery && (
          <button
            type="button"
            onClick={() => setRepoQuery('')}
            aria-label="Limpar busca"
            className="text-neutral-400 hover:text-neutral-700 dark:hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {busy && (
        <div className="shrink-0 border-b border-[#388E3C]/30 bg-[#388E3C]/10 px-4 py-2 text-xs font-medium text-[#2E7D32] dark:text-[#81C784]">
          {busy}
        </div>
      )}

      {/* ZArchiver Full-Bleed Repo List */}
      <div className="min-h-0 flex-1 overflow-y-auto bg-white pb-24 dark:bg-[#141414]">
        {repos === null ? (
          <div className="p-10 text-center text-sm text-neutral-500 dark:text-[#888888]">
            Carregando repositórios...
          </div>
        ) : filteredRepos.length === 0 ? (
          <div className="p-12 text-center">
            <div className="mx-auto mb-3 flex justify-center">
              <ZFolderTile />
            </div>
            <p className="text-sm font-medium text-neutral-700 dark:text-[#ECECEC]">
              Nenhum repositório listado ainda
            </p>
            <p className="mt-1 text-xs text-neutral-500 dark:text-[#888888]">
              Digite um usuário ou link acima (ex: kalidade-br ou kalidade-br/bodycam) — sem precisar de GitHub Key.
            </p>
          </div>
        ) : (
          filteredRepos.map((r) => {
            const ownerName = r.full_name.split('/')[0] || ghUser?.login || 'github';
            return (
              <div
                key={r.full_name}
                onClick={() => void openRepo(r.full_name)}
                className="flex cursor-pointer items-center gap-3.5 border-b border-neutral-200 px-4 py-3 transition-colors hover:bg-neutral-50 dark:border-[#222222] dark:hover:bg-[#1C1C1C]"
              >
                <ZFolderTile />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[15px] font-semibold text-neutral-900 dark:text-[#F1F1F1]">
                    /{r.name}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-neutral-500 tabular-nums dark:text-[#888888]">
                    <span>{ownerName}</span>
                    <span>{r.language || r.default_branch}</span>
                    <span>{formatDateShort(r.updated_at)}</span>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label={`Ações para ${r.full_name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setMenuRepo(r);
                  }}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-neutral-400 hover:bg-neutral-200/70 hover:text-neutral-700 dark:text-[#9E9E9E] dark:hover:bg-[#2A2A2A] dark:hover:text-white"
                >
                  <MoreVertical className="h-4 w-4" />
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* ZArchiver Floating '+' Button */}
      {fabOpen && (
        <div className="fixed inset-0 z-20 bg-black/40" onClick={() => setFabOpen(false)} />
      )}
      <div className="fixed bottom-5 right-5 z-30 flex flex-col items-end gap-2.5">
        {fabOpen && (
          <div className="min-w-[220px] overflow-hidden rounded-xl border border-neutral-200 bg-white p-1.5 shadow-2xl dark:border-[#2F2F2F] dark:bg-[#1E1E1E]">
            {connected && (
              <button
                type="button"
                onClick={() => {
                  setFabOpen(false);
                  setValA('');
                  setValB('');
                  setFlagA(false);
                  setModal({ type: 'createRepo' });
                }}
                className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm font-medium text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
              >
                <FolderPlus className="h-4 w-4 text-[#E9BC48]" />
                Novo Repositório
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setFabOpen(false);
                setValA('');
                setFlagA(connected);
                setModal({ type: 'importRepo' });
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
            >
              <GitFork className="h-4 w-4 text-[#4CAF50]" />
              Abrir / Importar Repo
            </button>
            <button
              type="button"
              onClick={() => {
                setFabOpen(false);
                setEditingKey(true);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
            >
              <KeyRound className="h-4 w-4 text-sky-400" />
              {connected ? 'Trocar GitHub Key' : 'Conectar Key (opcional)'}
            </button>
          </div>
        )}
        <button
          type="button"
          onClick={() => setFabOpen((o) => !o)}
          aria-label="Ações GitHub"
          className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#388E3C] text-white shadow-xl transition-transform hover:bg-[#43A047] active:scale-95"
        >
          {fabOpen ? <X className="h-6 w-6" /> : <Plus className="h-6 w-6" />}
        </button>
      </div>

      {/* Repo Context Menu */}
      {menuRepo && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/60 p-4 sm:items-center" onClick={() => setMenuRepo(null)}>
          <div className="w-full max-w-sm rounded-xl border border-neutral-200 bg-white p-2 dark:border-[#2F2F2F] dark:bg-[#1E1E1E]" onClick={(e) => e.stopPropagation()}>
            <div className="border-b border-neutral-100 px-3 py-2.5 text-sm font-semibold text-neutral-900 dark:border-[#2B2B2B] dark:text-white">
              /{menuRepo.name}
            </div>
            <div className="flex flex-col py-1 text-sm">
              <button
                type="button"
                className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                onClick={() => {
                  const target = menuRepo;
                  setMenuRepo(null);
                  void openRepo(target.full_name);
                }}
              >
                <FolderGit2 className="h-4 w-4" /> Abrir arquivos
              </button>
              <button
                type="button"
                className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                onClick={() => {
                  const target = menuRepo;
                  setMenuRepo(null);
                  const slugGuess = target.name.replace(/[^a-zA-Z0-9.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '') || 'site';
                  void publishGithubDirect(target, target.default_branch || 'main', slugGuess);
                }}
              >
                <Play className="h-4 w-4 text-[#4CAF50]" /> Hospedar site (/{menuRepo.name})
              </button>
              <button
                type="button"
                className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                onClick={() => {
                  const r = menuRepo;
                  setMenuRepo(null);
                  void (async () => {
                    setBusy(`Baixando ${r.name}.zip...`);
                    try {
                      const bytes = await G.downloadRepoZipBytes(r.full_name, r.default_branch);
                      const a = document.createElement('a');
                      a.href = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/zip' }));
                      a.download = `${r.name}-${r.default_branch}.zip`;
                      a.click();
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : 'Erro ao baixar ZIP.', 'err');
                    } finally {
                      setBusy('');
                    }
                  })();
                }}
              >
                <Download className="h-4 w-4" /> Baixar ZIP
              </button>
              <button
                type="button"
                className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                onClick={() => {
                  const target = menuRepo;
                  setMenuRepo(null);
                  if (connected && target.permissions?.admin) {
                    setValA('');
                    setModal({ type: 'deleteRepo', repo: target });
                  } else {
                    void (async () => {
                      if (user) {
                        await deleteCloudGithubRepo(user.uid, makeSafeId(target.full_name.toLowerCase())).catch(() => {});
                      } else {
                        writeLocalSavedRepos(readLocalSavedRepos().filter((x) => x.full_name.toLowerCase() !== target.full_name.toLowerCase()));
                      }
                      setRepos((prev) => (prev ?? []).filter((x) => x.full_name.toLowerCase() !== target.full_name.toLowerCase()));
                      onNotify('Atalho removido.');
                    })();
                  }
                }}
              >
                <Trash2 className="h-4 w-4" /> {connected && menuRepo.permissions?.admin ? 'Excluir repositório' : 'Remover da lista'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Repo Creation / Import / Delete Modals */}
      {modal && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-3 sm:p-4" onClick={() => setModal(null)}>
          <form
            className="max-h-[88dvh] w-full max-w-md overflow-y-auto rounded-xl border border-neutral-200 bg-white p-5 sm:p-6 dark:border-[#2F2F2F] dark:bg-[#1E1E1E]"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              if (modal.type === 'createRepo') {
                const name = valA.trim();
                if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name)) {
                  onNotify('Nome inválido.', 'err');
                  return;
                }
                setModal(null);
                void (async () => {
                  setBusy('Criando repositório...');
                  try {
                    const created = await G.createRepo(name, flagA, valB.trim());
                    setRepos((prev) => [created, ...(prev ?? [])]);
                    await openRepo(created.full_name);
                    onNotify(`Repositório ${created.full_name} criado.`);
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : 'Erro ao criar repositório.', 'err');
                  } finally {
                    setBusy('');
                  }
                })();
              } else if (modal.type === 'importRepo') {
                const source = G.parseGithubRepoRef(valA);
                if (!source) {
                  setModal(null);
                  void handleQuickOpenInput(valA);
                  return;
                }
                setModal(null);
                void (async () => {
                  setBusy('Abrindo repositório...');
                  try {
                    let target = source;
                    if (connected && flagA) {
                      const forked = await G.forkRepo(source);
                      target = forked.full_name;
                      await loadAccountAndRepos();
                    }
                    await openRepo(target);
                    onNotify(connected && flagA ? 'Cópia (fork) criada e aberta.' : 'Repositório salvo e aberto.');
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : 'Erro ao importar.', 'err');
                  } finally {
                    setBusy('');
                  }
                })();
              } else if (modal.type === 'deleteRepo') {
                if (valA.trim() !== modal.repo.name) {
                  onNotify('Nome não confere.', 'err');
                  return;
                }
                const target = modal.repo;
                setModal(null);
                void (async () => {
                  setBusy('Excluindo repositório...');
                  try {
                    await G.deleteRepo(target.full_name);
                    setRepos((prev) => (prev ?? []).filter((x) => x.full_name !== target.full_name));
                    onNotify(`Repositório ${target.full_name} excluído.`);
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : 'Erro ao excluir.', 'err');
                  } finally {
                    setBusy('');
                  }
                })();
              }
            }}
          >
            <h3 className="mb-3 text-base font-semibold text-neutral-900 dark:text-white">
              {modal.type === 'createRepo' && 'Novo repositório no GitHub'}
              {modal.type === 'importRepo' && 'Importar / Fork do GitHub'}
              {modal.type === 'deleteRepo' && `Excluir ${modal.repo.full_name}?`}
            </h3>

            {modal.type === 'deleteRepo' ? (
              <>
                <p className="mb-3 text-sm text-neutral-600 dark:text-[#9E9E9E]">
                  Ação permanente. Digite <b>{modal.repo.name}</b> para confirmar.
                </p>
                <input
                  autoFocus
                  value={valA}
                  onChange={(e) => setValA(e.target.value)}
                  placeholder={modal.repo.name}
                  required
                  className="mb-5 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-red-500 dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                />
              </>
            ) : modal.type === 'importRepo' ? (
              <>
                <input
                  autoFocus
                  value={valA}
                  onChange={(e) => setValA(e.target.value)}
                  placeholder="https://github.com/kalidade-br/gitx-v2"
                  required
                  className="mb-3 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                />
                {connected && (
                  <label className="mb-5 flex items-center gap-2 text-sm text-neutral-700 dark:text-[#CCCCCC]">
                    <input
                      type="checkbox"
                      checked={flagA}
                      onChange={(e) => setFlagA(e.target.checked)}
                      className="h-4 w-4 accent-[#388E3C]"
                    />
                    Criar fork na minha conta GitHub
                  </label>
                )}
              </>
            ) : (
              <>
                <input
                  autoFocus
                  value={valA}
                  onChange={(e) => setValA(e.target.value)}
                  placeholder="nome-do-repositorio"
                  required
                  className="mb-3 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                />
                <input
                  value={valB}
                  onChange={(e) => setValB(e.target.value)}
                  placeholder="Descrição (opcional)"
                  className="mb-3 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                />
                <label className="mb-5 flex items-center gap-2 text-sm text-neutral-700 dark:text-[#CCCCCC]">
                  <input
                    type="checkbox"
                    checked={flagA}
                    onChange={(e) => setFlagA(e.target.checked)}
                    className="h-4 w-4 accent-[#388E3C]"
                  />
                  Repositório privado
                </label>
              </>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setModal(null)}
                className="rounded-lg border border-neutral-300 px-4 py-2 text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:border-[#3A3A3A] dark:text-[#CCCCCC] dark:hover:bg-[#2A2A2A]"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className={`rounded-lg px-4 py-2 text-xs font-semibold text-white ${
                  modal.type === 'deleteRepo' ? 'bg-red-600 hover:bg-red-500' : 'bg-[#388E3C] hover:bg-[#43A047]'
                }`}
              >
                Confirmar
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
