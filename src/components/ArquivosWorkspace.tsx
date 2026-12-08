import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Copy,
  Download,
  ExternalLink,
  FilePlus2,
  Folder,
  FolderPlus,
  FolderUp,
  Globe,
  Lock,
  MoreVertical,
  Pencil,
  Play,
  Plus,
  Rocket,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  createCloudProject,
  deleteCloudFiles,
  deleteCloudProject,
  listCloudProjectFiles,
  listPublicProjects,
  listUserProjects,
  pathToFileId,
  updateCloudProject,
  upsertCloudFiles,
  type CloudFileNode,
  type CloudProject,
} from '../lib/firebase';
import {
  baseOf,
  contentStringToBytes,
  dirOf,
  formatBytes,
  formatDateShort,
  formatDateTime,
  isImageFile,
  isTextFile,
  joinPath,
  readBrowserFileContent,
} from '../lib/file-utils';
import { realtime } from '../lib/realtime';
import * as G from '../lib/github';
import { CodeEditorModal } from './CodeEditorModal';
import { ZFileTile, ZFolderTile } from './ZArchiverIcons';
import type { WorkspaceHeaderMeta } from '../App';

interface ArquivosWorkspaceProps {
  user: User | null;
  username: string;
  githubConnected: boolean;
  refreshSignal?: number;
  onHeaderMetaChange?: (meta: WorkspaceHeaderMeta) => void;
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
  onOpenGithubMode: () => void;
  externalProjectTrigger?: CloudProject | null;
  onClearExternalProject?: () => void;
}

const LOCAL_PROJECTS_KEY = 'gitx_local_projects_v1';
const LOCAL_FILES_PREFIX = 'gitx_local_files_v1_';

function readLocalProjects(): CloudProject[] {
  try {
    const raw = localStorage.getItem(LOCAL_PROJECTS_KEY);
    return raw ? (JSON.parse(raw) as CloudProject[]) : [];
  } catch {
    return [];
  }
}

function writeLocalProjects(projects: CloudProject[]) {
  try {
    localStorage.setItem(LOCAL_PROJECTS_KEY, JSON.stringify(projects));
  } catch {
    // ignore
  }
}

export function readLocalProjectFiles(projectId: string): CloudFileNode[] {
  try {
    const raw = localStorage.getItem(LOCAL_FILES_PREFIX + projectId);
    return raw ? (JSON.parse(raw) as CloudFileNode[]) : [];
  } catch {
    return [];
  }
}

export function writeLocalProjectFiles(projectId: string, files: CloudFileNode[]) {
  try {
    localStorage.setItem(LOCAL_FILES_PREFIX + projectId, JSON.stringify(files));
  } catch {
    // ignore
  }
}

export function ArquivosWorkspace({
  user,
  username,
  githubConnected,
  refreshSignal = 0,
  onHeaderMetaChange,
  onNotify,
  onOpenGithubMode,
  externalProjectTrigger,
  onClearExternalProject,
}: ArquivosWorkspaceProps) {
  const [projects, setProjects] = useState<CloudProject[] | null>(null);
  const [publicProjects, setPublicProjects] = useState<CloudProject[]>([]);
  const [showPublic, setShowPublic] = useState(false);
  const [search, setSearch] = useState('');
  const [activeProject, setActiveProject] = useState<CloudProject | null>(null);

  // Project explorer state
  const [files, setFiles] = useState<CloudFileNode[] | null>(null);
  const [cwd, setCwd] = useState('/');
  const [fileQuery, setFileQuery] = useState('');
  const [busy, setBusy] = useState('');
  const [fabOpen, setFabOpen] = useState(false);
  const [menuProject, setMenuProject] = useState<CloudProject | null>(null);
  const [menuFile, setMenuFile] = useState<CloudFileNode | null>(null);
  const [modal, setModal] = useState<
    | { type: 'newProject' }
    | { type: 'renameProject'; project: CloudProject }
    | { type: 'deleteProject'; project: CloudProject }
    | { type: 'exportGithub'; project: CloudProject }
    | { type: 'newFile' }
    | { type: 'newFolder' }
    | { type: 'renameFile'; node: CloudFileNode }
    | { type: 'deleteFile'; node: CloudFileNode }
    | null
  >(null);
  const [inputVal, setInputVal] = useState('');
  const [inputDesc, setInputDesc] = useState('');
  const [inputPrivate, setInputPrivate] = useState(false);
  const [editingFile, setEditingFile] = useState<CloudFileNode | null>(null);
  const [savingEditor, setSavingEditor] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [mediaPreview, setMediaPreview] = useState<{ name: string; url: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const loadProjects = useCallback(async () => {
    try {
      if (user) {
        const [mine, pubs] = await Promise.all([
          listUserProjects(user.uid),
          listPublicProjects(),
        ]);
        setProjects(mine);
        setPublicProjects(pubs.filter((p) => p.ownerId !== user.uid));
      } else {
        setProjects(readLocalProjects());
        const pubs = await listPublicProjects().catch(() => []);
        setPublicProjects(pubs);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao carregar projetos.', 'err');
      setProjects([]);
    }
  }, [user, onNotify]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    if (externalProjectTrigger) {
      setActiveProject(externalProjectTrigger);
      setCwd('/');
      onClearExternalProject?.();
      void loadProjects();
    }
  }, [externalProjectTrigger, onClearExternalProject, loadProjects]);

  const loadFiles = useCallback(
    async (project: CloudProject) => {
      try {
        if ((user && project.ownerId !== 'local') || project.isPublic) {
          const rows = await listCloudProjectFiles(project.id);
          setFiles(rows);
        } else {
          setFiles(readLocalProjectFiles(project.id));
        }
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Erro ao carregar arquivos.', 'err');
        setFiles([]);
      }
    },
    [user, onNotify],
  );

  // Sync top green bar refresh button
  useEffect(() => {
    if (refreshSignal === 0) return;
    if (activeProject) {
      void loadFiles(activeProject);
    } else {
      void loadProjects();
    }
  }, [refreshSignal, activeProject, loadFiles, loadProjects]);

  // Sync top green header title + back action
  useEffect(() => {
    if (!onHeaderMetaChange) return;
    if (activeProject) {
      onHeaderMetaChange({
        subtitle: activeProject.name,
        onBack: () => {
          if (cwd !== '/') setCwd(dirOf(cwd));
          else setActiveProject(null);
        },
      });
    } else {
      onHeaderMetaChange({
        subtitle: showPublic ? 'Públicos' : user ? username : 'Arquivos',
        onBack: null,
      });
    }
  }, [activeProject, cwd, showPublic, user, username, onHeaderMetaChange]);

  useEffect(() => {
    setFabOpen(false);
    if (!activeProject) {
      realtime.joinRoom('global');
      setFiles(null);
      return;
    }
    realtime.joinRoom(`project:${activeProject.id}`);
    setCwd('/');
    setFileQuery('');
    void loadFiles(activeProject);
  }, [activeProject, loadFiles]);

  // Listen to WebSocket real-time file & project updates
  useEffect(() => {
    return realtime.subscribeEvents((ev) => {
      if (!activeProject) {
        if (ev.type === 'project:updated') {
          void loadProjects();
        }
        return;
      }
      if (ev.room !== `project:${activeProject.id}`) return;
      if (ev.type === 'file:upsert' || ev.type === 'file:delete') {
        void loadFiles(activeProject);
      }
    });
  }, [activeProject, loadFiles, loadProjects]);

  const isOwner = !activeProject || (user ? activeProject.ownerId === user.uid : activeProject.ownerId === 'local');

  const getProjectSlug = useCallback((project: CloudProject): string => {
    if (project.slug && G.isValidSiteSlug(project.slug)) return project.slug;
    try {
      return G.normalizeSiteSlug(project.name);
    } catch {
      return project.id;
    }
  }, []);

  const syncProjectHosting = useCallback(
    async (project: CloudProject, fileRows: CloudFileNode[]): Promise<string> => {
      const idToken = user ? await user.getIdToken() : undefined;
      const slug = getProjectSlug(project);
      const res = await fetch('/api/hosting/sync', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
        },
        body: JSON.stringify({
          projectId: project.id,
          name: project.name,
          slug,
          githubUpstream: project.sourceRepo ? { repo: project.sourceRepo, branch: 'HEAD' } : undefined,
          files: fileRows.map((f) => ({
            path: f.path,
            kind: f.kind,
            content: f.content,
          })),
        }),
      });
      const json = (await res.json()) as { url?: string; error?: string };
      if (!res.ok || !json.url) throw new Error(json.error || 'Falha ao iniciar servidor de preview.');
      return json.url;
    },
    [user, getProjectSlug],
  );

  const saveNodes = async (
    project: CloudProject,
    items: Array<{ path: string; kind: 'f' | 'd'; content: string }>,
  ) => {
    if (user) {
      await upsertCloudFiles(project.id, user.uid, items);
    } else {
      const current = readLocalProjectFiles(project.id);
      const map = new Map(current.map((n) => [n.path, n]));
      for (const it of items) {
        const id = pathToFileId(it.path);
        map.set(it.path, {
          id,
          projectId: project.id,
          ownerId: 'local',
          path: it.path,
          kind: it.kind,
          content: it.content,
          size: new Blob([it.content]).size,
          updatedAt: new Date().toISOString(),
        });
      }
      writeLocalProjectFiles(project.id, Array.from(map.values()));
    }
    if (project.isPublic) {
      const latest = user
        ? await listCloudProjectFiles(project.id).catch(() => [])
        : readLocalProjectFiles(project.id);
      if (latest.length) void syncProjectHosting(project, latest).catch(() => {});
    }
    realtime.send({
      type: 'file:upsert',
      room: `project:${project.id}`,
      count: items.length,
    });
  };

  const removeNodes = async (project: CloudProject, targetIds: string[], targetPaths: string[]) => {
    if (user) {
      await deleteCloudFiles(project.id, targetIds);
    } else {
      const pathSet = new Set(targetPaths);
      const next = readLocalProjectFiles(project.id).filter((f) => !pathSet.has(f.path));
      writeLocalProjectFiles(project.id, next);
    }
    realtime.send({
      type: 'file:delete',
      room: `project:${project.id}`,
      count: targetIds.length,
    });
  };

  const handleCreateProject = async () => {
    const name = inputVal.trim();
    if (!name) return;
    let slug: string;
    try {
      slug = G.normalizeSiteSlug(inputDesc.trim() || name);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Link inválido.', 'err');
      return;
    }
    setBusy('Criando projeto...');
    try {
      let created: CloudProject;
      if (user) {
        created = await createCloudProject({
          ownerId: user.uid,
          ownerUsername: username,
          name,
          slug,
          isPublic: !inputPrivate,
        });
      } else {
        created = {
          id: `local_${Date.now().toString(36)}`,
          ownerId: 'local',
          ownerUsername: 'local',
          name,
          slug,
          isPublic: false,
          fileCount: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        writeLocalProjects([created, ...readLocalProjects()]);
      }
      setModal(null);
      await loadProjects();
      setActiveProject(created);
      onNotify(`Projeto "${created.name}" criado.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao criar projeto.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleRenameProject = async (project: CloudProject) => {
    const nextName = inputVal.trim();
    if (!nextName) return;
    let nextSlug: string;
    try {
      nextSlug = G.normalizeSiteSlug(inputDesc.trim() || nextName);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Link inválido.', 'err');
      return;
    }
    setBusy('Salvando...');
    try {
      if (user) {
        await updateCloudProject(project.id, { name: nextName, slug: nextSlug });
      } else {
        const list = readLocalProjects().map((p) => (p.id === project.id ? { ...p, name: nextName, slug: nextSlug } : p));
        writeLocalProjects(list);
      }
      if (activeProject?.id === project.id) setActiveProject({ ...activeProject, name: nextName, slug: nextSlug });
      setModal(null);
      await loadProjects();
      onNotify('Projeto atualizado.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Falha ao atualizar.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleTogglePublic = async (project: CloudProject) => {
    if (!user) {
      onNotify('Entre com o Google para publicar projetos na nuvem.', 'err');
      return;
    }
    setBusy('Atualizando visibilidade...');
    try {
      const nextPub = !project.isPublic;
      await updateCloudProject(project.id, { isPublic: nextPub });
      if (nextPub) {
        const projectFiles = await listCloudProjectFiles(project.id);
        await syncProjectHosting({ ...project, isPublic: true }, projectFiles);
      }
      await loadProjects();
      if (activeProject?.id === project.id) setActiveProject({ ...activeProject, isPublic: nextPub });
      onNotify(nextPub ? 'Projeto publicado como site.' : 'Projeto tornado privado.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Falha ao alterar visibilidade.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleDeleteProject = async (project: CloudProject) => {
    setBusy('Excluindo projeto...');
    try {
      if (user) {
        await deleteCloudProject(project.id);
      } else {
        writeLocalProjects(readLocalProjects().filter((p) => p.id !== project.id));
        localStorage.removeItem(LOCAL_FILES_PREFIX + project.id);
      }
      if (activeProject?.id === project.id) setActiveProject(null);
      setModal(null);
      await loadProjects();
      onNotify('Projeto excluído.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao excluir projeto.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleExportToGithub = async (project: CloudProject) => {
    if (!githubConnected) {
      onNotify('Conecte sua GitHub Key na aba GitHub primeiro.', 'err');
      onOpenGithubMode();
      return;
    }
    const repoName = inputVal.trim();
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(repoName)) {
      onNotify('Nome de repositório inválido.', 'err');
      return;
    }
    setBusy('Exportando para o GitHub...');
    try {
      const projectFiles = user
        ? await listCloudProjectFiles(project.id)
        : readLocalProjectFiles(project.id);
      const onlyFiles = projectFiles.filter((f) => f.kind === 'f');
      if (!onlyFiles.length) throw new Error('Projeto sem arquivos para exportar.');
      const created = await G.createRepo(repoName, inputPrivate, inputDesc.trim());
      const changes: G.RepoChange[] = onlyFiles.map((f) => ({
        path: f.path.replace(/^\/+/, ''),
        content: contentStringToBytes(f.content),
      }));
      await G.commitChanges(
        created.full_name,
        created.default_branch,
        `Exporta projeto ${project.name} do Git X`,
        changes,
        (done, total) => {
          setBusy(`Enviando ${done}/${total}...`);
          realtime.emitProgress('global', 'export', `Enviando ${done}/${total} para ${created.full_name}`, Math.round((done / total) * 100));
        },
      );
      setModal(null);
      onNotify(`Exportado para ${created.full_name} com ${onlyFiles.length} arquivos.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Falha ao exportar para GitHub.', 'err');
    } finally {
      setBusy('');
    }
  };

  // Explorer operations
  const fileMap = useMemo(() => {
    const m = new Map<string, CloudFileNode>();
    for (const f of files ?? []) m.set(f.path, f);
    return m;
  }, [files]);

  const ensureParentDirs = (targetPath: string) => {
    const dirs: Array<{ path: string; kind: 'd'; content: string }> = [];
    let parent = dirOf(targetPath);
    while (parent !== '/' && !fileMap.has(parent)) {
      dirs.push({ path: parent, kind: 'd', content: '' });
      parent = dirOf(parent);
    }
    return dirs;
  };

  const handleUploadFiles = async (fileList: FileList | null, preserveRelative = false) => {
    if (!fileList?.length || !activeProject) return;
    setBusy('Enviando arquivos...');
    try {
      const toSave: Array<{ path: string; kind: 'f' | 'd'; content: string }> = [];
      const seenDirs = new Set<string>();
      for (const f of Array.from(fileList)) {
        if (f.size > 940000) {
          onNotify(`Arquivo ignorado (> 940 KB): ${f.name}`, 'err');
          continue;
        }
        const content = await readBrowserFileContent(f);
        if (new TextEncoder().encode(content).length > 940000) {
          onNotify(`Arquivo ignorado (conteúdo codificado > 940 KB): ${f.name}`, 'err');
          continue;
        }
        const rel = preserveRelative && f.webkitRelativePath ? f.webkitRelativePath : f.name;
        const cleanRel = rel.replace(/\\/g, '/').replace(/^\/+/, '');
        const fullPath = joinPath(cwd, cleanRel);
        for (const d of ensureParentDirs(fullPath)) {
          if (!seenDirs.has(d.path)) {
            seenDirs.add(d.path);
            toSave.push(d);
          }
        }
        toSave.push({ path: fullPath, kind: 'f', content });
      }
      if (toSave.length) {
        await saveNodes(activeProject, toSave);
        await loadFiles(activeProject);
        onNotify(`${toSave.filter((x) => x.kind === 'f').length} arquivo(s) enviados.`);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro no upload.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleCreateNode = async (kind: 'f' | 'd') => {
    if (!activeProject) return;
    const name = inputVal.trim();
    if (!name || name.includes('/')) {
      onNotify('Nome inválido.', 'err');
      return;
    }
    const target = joinPath(cwd, name);
    if (fileMap.has(target)) {
      onNotify('Já existe um item com esse nome.', 'err');
      return;
    }
    setBusy('Criando...');
    try {
      await saveNodes(activeProject, [{ path: target, kind, content: '' }]);
      setModal(null);
      await loadFiles(activeProject);
      if (kind === 'f') {
        const created: CloudFileNode = {
          id: pathToFileId(target),
          projectId: activeProject.id,
          ownerId: user?.uid || 'local',
          path: target,
          kind: 'f',
          content: '',
          size: 0,
        };
        setEditingFile(created);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Falha ao criar item.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleRenameNode = async (node: CloudFileNode) => {
    if (!activeProject || !files) return;
    const nextName = inputVal.trim();
    if (!nextName || nextName.includes('/')) {
      onNotify('Nome inválido.', 'err');
      return;
    }
    const nextPath = joinPath(dirOf(node.path), nextName);
    if (nextPath === node.path) {
      setModal(null);
      return;
    }
    if (fileMap.has(nextPath)) {
      onNotify('Já existe um item com esse nome.', 'err');
      return;
    }
    setBusy('Renomeando...');
    try {
      const affected = files.filter((f) => f.path === node.path || f.path.startsWith(node.path + '/'));
      const newItems = affected.map((f) => ({
        path: nextPath + f.path.slice(node.path.length),
        kind: f.kind,
        content: f.content,
      }));
      await saveNodes(activeProject, newItems);
      await removeNodes(
        activeProject,
        affected.map((f) => f.id),
        affected.map((f) => f.path),
      );
      setModal(null);
      await loadFiles(activeProject);
      onNotify('Renomeado.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao renomear.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleDeleteNode = async (node: CloudFileNode) => {
    if (!activeProject || !files) return;
    setBusy('Excluindo...');
    try {
      const affected = files.filter((f) => f.path === node.path || f.path.startsWith(node.path + '/'));
      await removeNodes(
        activeProject,
        affected.map((f) => f.id),
        affected.map((f) => f.path),
      );
      setModal(null);
      await loadFiles(activeProject);
      onNotify(`${affected.length} item(ns) excluído(s).`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Erro ao excluir.', 'err');
    } finally {
      setBusy('');
    }
  };

  const handleRunProject = async () => {
    if (!activeProject || !files) return;
    setBusy('Preparando execução ao vivo...');
    try {
      const url = await syncProjectHosting(activeProject, files);
      setPreviewUrl(url + '?t=' + Date.now());
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Não foi possível executar o projeto.', 'err');
    } finally {
      setBusy('');
    }
  };

  const visibleEntries = useMemo(() => {
    const list = (files ?? []).filter((f) => dirOf(f.path) === cwd);
    const q = fileQuery.trim().toLowerCase();
    const filtered = q ? list.filter((f) => baseOf(f.path).toLowerCase().includes(q)) : list;
    return filtered.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'd' ? -1 : 1;
      return baseOf(a.path).localeCompare(baseOf(b.path), 'pt-BR', { numeric: true });
    });
  }, [files, cwd, fileQuery]);

  const filteredProjects = useMemo(() => {
    const base = showPublic ? publicProjects : (projects ?? []);
    const q = search.trim().toLowerCase();
    return q ? base.filter((p) => p.name.toLowerCase().includes(q)) : base;
  }, [showPublic, publicProjects, projects, search]);

  // PROJECT EXPLORER VIEW (inside a project)
  if (activeProject) {
    const segments = cwd === '/' ? [] : cwd.slice(1).split('/');
    const slug = getProjectSlug(activeProject);

    return (
      <section className="relative flex min-h-0 flex-1 flex-col">
        {/* ZArchiver Dark Green Path Sub-Bar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 bg-[#2B6E30] px-3 py-2 text-xs text-white sm:px-4">
          <nav aria-label="Caminho da pasta" className="flex min-w-0 flex-1 flex-wrap items-center gap-0.5 font-mono">
            <button
              type="button"
              onClick={() => setActiveProject(null)}
              className="hover:underline"
            >
              /
            </button>
            <button
              type="button"
              onClick={() => setCwd('/')}
              className="truncate hover:underline"
            >
              {activeProject.name}
            </button>
            {segments.map((seg, idx) => {
              const segPath = '/' + segments.slice(0, idx + 1).join('/');
              return (
                <span key={segPath} className="flex items-center">
                  <span>/</span>
                  <button type="button" onClick={() => setCwd(segPath)} className="hover:underline">
                    {seg}
                  </button>
                </span>
              );
            })}
          </nav>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                const full = `${window.location.origin}/${encodeURIComponent(slug)}`;
                navigator.clipboard.writeText(full).then(() => onNotify(`Link copiado: ${full}`)).catch(() => {});
              }}
              title="Copiar link do site hospedado"
              className="inline-flex min-h-[32px] max-w-[140px] items-center gap-1 truncate rounded bg-black/20 px-2.5 py-1 font-mono text-white/90 hover:bg-black/30 hover:text-white"
            >
              /{slug}
            </button>
            <button
              type="button"
              onClick={() => void handleRunProject()}
              className="inline-flex min-h-[32px] items-center gap-1.5 whitespace-nowrap rounded bg-white/15 px-3 py-1 text-xs font-semibold text-white transition-colors hover:bg-white/25"
            >
              <Play className="h-3 w-3 shrink-0" />
              Executar Site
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

        {busy && (
          <div className="shrink-0 border-b border-[#388E3C]/30 bg-[#388E3C]/10 px-4 py-2 text-xs font-medium text-[#2E7D32] dark:text-[#81C784]">
            {busy}
          </div>
        )}

        {/* ZArchiver Full-Bleed File List */}
        <div className="min-h-0 flex-1 overflow-y-auto bg-white pb-24 dark:bg-[#141414]">
          {cwd !== '/' ? (
            <button
              type="button"
              onClick={() => setCwd(dirOf(cwd))}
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
              onClick={() => setActiveProject(null)}
              className="flex w-full items-center gap-3.5 border-b border-neutral-200 px-4 py-3 text-left transition-colors hover:bg-neutral-50 dark:border-[#222222] dark:hover:bg-[#1C1C1C]"
            >
              <ZFolderTile />
              <div className="min-w-0 flex-1">
                <div className="font-mono text-[15px] font-semibold text-neutral-900 dark:text-[#F1F1F1]">..</div>
                <div className="text-xs text-neutral-500 dark:text-[#888888]">Voltar aos projetos</div>
              </div>
            </button>
          )}

          {files === null ? (
            <div className="p-10 text-center text-sm text-neutral-500 dark:text-[#888888]">
              Carregando arquivos...
            </div>
          ) : visibleEntries.length === 0 ? (
            <div className="p-12 text-center">
              <p className="text-sm text-neutral-500 dark:text-[#888888]">Pasta vazia</p>
              {isOwner && (
                <button
                  type="button"
                  onClick={() => {
                    setInputVal('index.html');
                    setModal({ type: 'newFile' });
                  }}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[#388E3C] px-4 py-2 text-xs font-semibold text-white hover:bg-[#43A047]"
                >
                  <FilePlus2 className="h-3.5 w-3.5" />
                  Criar primeiro arquivo
                </button>
              )}
            </div>
          ) : (
            visibleEntries.map((node) => {
              const name = baseOf(node.path);
              return (
                <div
                  key={node.path}
                  onClick={() => {
                    if (node.kind === 'd') {
                      setCwd(node.path);
                      setFileQuery('');
                    } else if (isImageFile(name)) {
                      setMediaPreview({ name, url: node.content });
                    } else if (isTextFile(name)) {
                      setEditingFile(node);
                    } else {
                      const bytes = contentStringToBytes(node.content);
                      const blob = new Blob([bytes as BlobPart]);
                      const a = document.createElement('a');
                      a.href = URL.createObjectURL(blob);
                      a.download = name;
                      a.click();
                    }
                  }}
                  className="flex cursor-pointer items-center gap-3.5 border-b border-neutral-200 px-4 py-3 transition-colors hover:bg-neutral-50 dark:border-[#222222] dark:hover:bg-[#1C1C1C]"
                >
                  {node.kind === 'd' ? <ZFolderTile /> : <ZFileTile name={name} />}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[15px] font-semibold text-neutral-900 dark:text-[#F1F1F1]">
                      {node.kind === 'd' ? `/${name}` : name}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-neutral-500 tabular-nums dark:text-[#888888]">
                      <span>{node.kind === 'd' ? 'Pasta' : formatBytes(node.size)}</span>
                      <span>{formatDateTime(node.updatedAt)}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Ações para ${name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuFile(node);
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

        {/* ZArchiver Floating Action Menu & Squircle Green '+' Button */}
        {fabOpen && (
          <div
            className="fixed inset-0 z-20 bg-black/40"
            onClick={() => setFabOpen(false)}
          />
        )}
        <div className="fixed bottom-5 right-5 z-30 flex flex-col items-end gap-2.5">
          {fabOpen && (
            <div className="min-w-[210px] overflow-hidden rounded-xl border border-neutral-200 bg-white p-1.5 shadow-2xl dark:border-[#2F2F2F] dark:bg-[#1E1E1E]">
              <button
                type="button"
                onClick={() => {
                  setFabOpen(false);
                  void handleRunProject();
                }}
                className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm font-medium text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
              >
                <Play className="h-4 w-4 text-[#4CAF50]" />
                Executar Site
              </button>
              {isOwner && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setFabOpen(false);
                      setInputVal('');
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
                      setInputVal('');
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
                </>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={() => setFabOpen((o) => !o)}
            aria-label="Ações de arquivo"
            className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#388E3C] text-white shadow-xl transition-transform hover:bg-[#43A047] active:scale-95"
          >
            {fabOpen ? <X className="h-6 w-6" /> : <Plus className="h-6 w-6" />}
          </button>
        </div>

        {/* File Context Menu */}
        {menuFile && (
          <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/60 p-4 sm:items-center" onClick={() => setMenuFile(null)}>
            <div className="w-full max-w-sm rounded-xl border border-neutral-200 bg-white p-2 dark:border-[#2F2F2F] dark:bg-[#1E1E1E]" onClick={(e) => e.stopPropagation()}>
              <div className="border-b border-neutral-100 px-3 py-2.5 text-sm font-semibold text-neutral-900 dark:border-[#2B2B2B] dark:text-white">
                {baseOf(menuFile.path)}
              </div>
              <div className="flex flex-col py-1 text-sm">
                {menuFile.kind === 'f' && (
                  <button
                    type="button"
                    className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                    onClick={() => {
                      const bytes = contentStringToBytes(menuFile.content);
                      const a = document.createElement('a');
                      a.href = URL.createObjectURL(new Blob([bytes as BlobPart]));
                      a.download = baseOf(menuFile.path);
                      a.click();
                      setMenuFile(null);
                    }}
                  >
                    <Download className="h-4 w-4" /> Baixar
                  </button>
                )}
                {isOwner && (
                  <>
                    <button
                      type="button"
                      className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                      onClick={() => {
                        setInputVal(baseOf(menuFile.path));
                        setModal({ type: 'renameFile', node: menuFile });
                        setMenuFile(null);
                      }}
                    >
                      <Pencil className="h-4 w-4" /> Renomear
                    </button>
                    <button
                      type="button"
                      className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                      onClick={() => {
                        setModal({ type: 'deleteFile', node: menuFile });
                        setMenuFile(null);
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
            mode="arquivos"
            canWrite={isOwner}
            saving={savingEditor}
            onClose={() => setEditingFile(null)}
            onSave={async (newContent) => {
              setSavingEditor(true);
              try {
                await saveNodes(activeProject, [{ path: editingFile.path, kind: 'f', content: newContent }]);
                await loadFiles(activeProject);
                setEditingFile({ ...editingFile, content: newContent });
                onNotify('Arquivo salvo na nuvem.');
              } finally {
                setSavingEditor(false);
              }
            }}
            onRunPreview={async (newContent) => {
              setSavingEditor(true);
              try {
                if (isOwner) {
                  await saveNodes(activeProject, [{ path: editingFile.path, kind: 'f', content: newContent }]);
                }
                const updated = (files ?? []).map((f) =>
                  f.path === editingFile.path ? { ...f, content: newContent } : f,
                );
                if (!updated.some((f) => f.path === editingFile.path)) {
                  updated.push({ ...editingFile, content: newContent });
                }
                const url = await syncProjectHosting(activeProject, updated);
                await loadFiles(activeProject);
                setEditingFile(null);
                setPreviewUrl(url + '?t=' + Date.now());
              } finally {
                setSavingEditor(false);
              }
            }}
          />
        )}

        {/* Live Hosted Preview Modal */}
        {previewUrl && (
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
              title={`Preview de ${activeProject.name}`}
              className="h-full w-full flex-1 bg-white"
            />
          </div>
        )}

        {/* Image Preview */}
        {mediaPreview && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6" onClick={() => setMediaPreview(null)}>
            <div className="max-h-[90vh] max-w-3xl overflow-hidden rounded-xl bg-[#1E1E1E] p-4" onClick={(e) => e.stopPropagation()}>
              <div className="mb-3 flex items-center justify-between text-sm text-white">
                <span>{mediaPreview.name}</span>
                <button type="button" onClick={() => setMediaPreview(null)} className="text-neutral-400 hover:text-white">Fechar</button>
              </div>
              <img src={mediaPreview.url} alt={mediaPreview.name} referrerPolicy="no-referrer" className="max-h-[75vh] rounded-lg object-contain" />
            </div>
          </div>
        )}

        {/* Explorer Modals */}
        {modal && (
          <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4" onClick={() => setModal(null)}>
            <form
              className="w-full max-w-md rounded-xl border border-neutral-200 bg-white p-6 dark:border-[#2F2F2F] dark:bg-[#1E1E1E]"
              onClick={(e) => e.stopPropagation()}
              onSubmit={(e) => {
                e.preventDefault();
                if (modal.type === 'newFile') void handleCreateNode('f');
                else if (modal.type === 'newFolder') void handleCreateNode('d');
                else if (modal.type === 'renameFile') void handleRenameNode(modal.node);
                else if (modal.type === 'deleteFile') void handleDeleteNode(modal.node);
              }}
            >
              <h3 className="mb-3 text-base font-semibold text-neutral-900 dark:text-white">
                {modal.type === 'newFile' && 'Novo arquivo'}
                {modal.type === 'newFolder' && 'Nova pasta'}
                {modal.type === 'renameFile' && 'Renomear item'}
                {modal.type === 'deleteFile' && `Excluir ${baseOf(modal.node.path)}?`}
              </h3>
              {modal.type === 'deleteFile' ? (
                <p className="mb-5 text-sm text-neutral-600 dark:text-[#9E9E9E]">
                  Esta ação remove o item permanentemente do projeto.
                </p>
              ) : (
                <input
                  autoFocus
                  value={inputVal}
                  onChange={(e) => setInputVal(e.target.value)}
                  placeholder={modal.type === 'newFolder' ? 'nome-da-pasta' : 'index.html'}
                  className="mb-5 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2.5 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                  required
                />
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
                    modal.type === 'deleteFile' ? 'bg-red-600 hover:bg-red-500' : 'bg-[#388E3C] hover:bg-[#43A047]'
                  }`}
                >
                  {modal.type === 'deleteFile' ? 'Excluir' : 'Confirmar'}
                </button>
              </div>
            </form>
          </div>
        )}
      </section>
    );
  }

  // PROJECT LIST VIEW (ZArchiver root)
  return (
    <section className="relative flex min-h-0 flex-1 flex-col">
      {/* ZArchiver Dark Green Path Bar */}
      <div className="flex shrink-0 items-center justify-between gap-3 bg-[#2B6E30] px-4 py-1.5 text-xs text-white">
        <span className="font-mono">/</span>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setShowPublic(!showPublic)}
            className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-white/90 hover:text-white hover:underline"
          >
            <Globe className="h-3.5 w-3.5" />
            {showPublic ? 'Ver meus projetos' : 'Explorar públicos'}
          </button>
          <span className="tabular-nums text-white/75">{filteredProjects.length}</span>
        </div>
      </div>

      {/* ZArchiver Edge-to-Edge Search Bar */}
      <div className="flex shrink-0 items-center gap-2.5 border-b border-neutral-200 bg-neutral-100 px-4 py-2.5 dark:border-[#2E2E2E] dark:bg-[#242424]">
        <Search className="h-4 w-4 shrink-0 text-neutral-400 dark:text-[#8E8E8E]" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Buscar..."
          className="min-w-0 flex-1 bg-transparent text-sm text-neutral-900 placeholder-neutral-400 outline-none dark:text-[#ECECEC] dark:placeholder-[#8E8E8E]"
        />
        {search && (
          <button
            type="button"
            onClick={() => setSearch('')}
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

      {/* ZArchiver Full-Bleed Project List */}
      <div className="min-h-0 flex-1 overflow-y-auto bg-white pb-24 dark:bg-[#141414]">
        {projects === null ? (
          <div className="p-10 text-center text-sm text-neutral-500 dark:text-[#888888]">
            Carregando projetos...
          </div>
        ) : filteredProjects.length === 0 ? (
          <div className="p-14 text-center">
            <div className="mx-auto mb-3 flex justify-center">
              <ZFolderTile />
            </div>
            <p className="text-sm font-medium text-neutral-700 dark:text-[#ECECEC]">
              Nenhum projeto encontrado
            </p>
            <p className="mt-1 text-xs text-neutral-500 dark:text-[#888888]">
              Toque no botão + para criar um projeto ou clone repositórios na aba GitHub.
            </p>
          </div>
        ) : (
          filteredProjects.map((p) => {
            const slug = getProjectSlug(p);
            return (
              <div
                key={p.id}
                onClick={() => setActiveProject(p)}
                className="flex cursor-pointer items-center gap-3.5 border-b border-neutral-200 px-4 py-3 transition-colors hover:bg-neutral-50 dark:border-[#222222] dark:hover:bg-[#1C1C1C]"
              >
                <ZFolderTile />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[15px] font-semibold text-neutral-900 dark:text-[#F1F1F1]">
                    /{p.name}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-neutral-500 tabular-nums dark:text-[#888888]">
                    <span>{p.ownerUsername}</span>
                    <span>{p.isPublic ? 'Público' : 'Privado'}</span>
                    <span className="font-mono">/{slug}</span>
                    <span>{formatDateShort(p.updatedAt)}</span>
                  </div>
                </div>
                {!showPublic && (
                  <button
                    type="button"
                    aria-label={`Menu do projeto ${p.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuProject(p);
                    }}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-neutral-400 hover:bg-neutral-200/70 hover:text-neutral-700 dark:text-[#9E9E9E] dark:hover:bg-[#2A2A2A] dark:hover:text-white"
                  >
                    <MoreVertical className="h-4 w-4" />
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* ZArchiver Floating '+' Button */}
      {fabOpen && (
        <div
          className="fixed inset-0 z-20 bg-black/40"
          onClick={() => setFabOpen(false)}
        />
      )}
      <div className="fixed bottom-5 right-5 z-30 flex flex-col items-end gap-2.5">
        {fabOpen && (
          <div className="min-w-[200px] overflow-hidden rounded-xl border border-neutral-200 bg-white p-1.5 shadow-2xl dark:border-[#2F2F2F] dark:bg-[#1E1E1E]">
            <button
              type="button"
              onClick={() => {
                setFabOpen(false);
                setInputVal('');
                setInputDesc('');
                setInputPrivate(false);
                setModal({ type: 'newProject' });
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm font-medium text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
            >
              <FolderPlus className="h-4 w-4 text-[#E9BC48]" />
              Novo Projeto
            </button>
            <button
              type="button"
              onClick={() => {
                setFabOpen(false);
                setShowPublic((s) => !s);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-sm text-neutral-800 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2B2B2B]"
            >
              <Globe className="h-4 w-4 text-[#4CAF50]" />
              {showPublic ? 'Meus projetos' : 'Explorar públicos'}
            </button>
          </div>
        )}
        <button
          type="button"
          onClick={() => setFabOpen((o) => !o)}
          aria-label="Novo projeto"
          className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#388E3C] text-white shadow-xl transition-transform hover:bg-[#43A047] active:scale-95"
        >
          {fabOpen ? <X className="h-6 w-6" /> : <Plus className="h-6 w-6" />}
        </button>
      </div>

      {/* Project Action Menu */}
      {menuProject && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/60 p-4 sm:items-center" onClick={() => setMenuProject(null)}>
          <div className="w-full max-w-sm rounded-xl border border-neutral-200 bg-white p-2 dark:border-[#2F2F2F] dark:bg-[#1E1E1E]" onClick={(e) => e.stopPropagation()}>
            <div className="border-b border-neutral-100 px-3 py-2.5 text-sm font-semibold text-neutral-900 dark:border-[#2B2B2B] dark:text-white">
              /{menuProject.name}
            </div>
            <div className="flex flex-col py-1 text-sm">
              <button
                type="button"
                className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                onClick={() => {
                  setActiveProject(menuProject);
                  setMenuProject(null);
                }}
              >
                <Folder className="h-4 w-4" /> Abrir arquivos
              </button>
              <button
                type="button"
                className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                onClick={() => {
                  void handleTogglePublic(menuProject);
                  setMenuProject(null);
                }}
              >
                {menuProject.isPublic ? <Lock className="h-4 w-4" /> : <Globe className="h-4 w-4" />}
                {menuProject.isPublic ? 'Tornar privado' : 'Publicar como site'}
              </button>
              {menuProject.isPublic && (
                <button
                  type="button"
                  className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                  onClick={() => {
                    const url = `${window.location.origin}/${encodeURIComponent(getProjectSlug(menuProject))}`;
                    navigator.clipboard.writeText(url).then(() => onNotify(`Link copiado: ${url}`)).catch(() => {});
                    setMenuProject(null);
                  }}
                >
                  <Copy className="h-4 w-4" /> Copiar link (/{getProjectSlug(menuProject)})
                </button>
              )}
              <button
                type="button"
                className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                onClick={() => {
                  setInputVal(menuProject.name.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-'));
                  setInputDesc(menuProject.description || '');
                  setInputPrivate(false);
                  setModal({ type: 'exportGithub', project: menuProject });
                  setMenuProject(null);
                }}
              >
                <Rocket className="h-4 w-4" /> Exportar para GitHub
              </button>
              <button
                type="button"
                className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-neutral-700 hover:bg-neutral-100 dark:text-[#ECECEC] dark:hover:bg-[#2A2A2A]"
                onClick={() => {
                  setInputVal(menuProject.name);
                  setInputDesc(menuProject.slug || '');
                  setModal({ type: 'renameProject', project: menuProject });
                  setMenuProject(null);
                }}
              >
                <Pencil className="h-4 w-4" /> Renomear / Link
              </button>
              <button
                type="button"
                className="flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-left text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                onClick={() => {
                  setModal({ type: 'deleteProject', project: menuProject });
                  setMenuProject(null);
                }}
              >
                <Trash2 className="h-4 w-4" /> Excluir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Project Modals */}
      {modal && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-3 sm:p-4" onClick={() => setModal(null)}>
          <form
            className="max-h-[88dvh] w-full max-w-md overflow-y-auto rounded-xl border border-neutral-200 bg-white p-5 sm:p-6 dark:border-[#2F2F2F] dark:bg-[#1E1E1E]"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              if (modal.type === 'newProject') void handleCreateProject();
              else if (modal.type === 'renameProject') void handleRenameProject(modal.project);
              else if (modal.type === 'deleteProject') void handleDeleteProject(modal.project);
              else if (modal.type === 'exportGithub') void handleExportToGithub(modal.project);
            }}
          >
            <h3 className="mb-3 text-base font-semibold text-neutral-900 dark:text-white">
              {modal.type === 'newProject' && 'Novo projeto'}
              {modal.type === 'renameProject' && 'Renomear projeto'}
              {modal.type === 'deleteProject' && `Excluir "${modal.project.name}"?`}
              {modal.type === 'exportGithub' && `Exportar "${modal.project.name}" para GitHub`}
            </h3>

            {modal.type === 'deleteProject' ? (
              <p className="mb-5 text-sm text-neutral-600 dark:text-[#9E9E9E]">
                Todos os arquivos dentro do projeto serão removidos permanentemente.
              </p>
            ) : (
              <>
                <label className="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-[#9E9E9E]">
                  {modal.type === 'exportGithub' ? 'Nome do novo repositório' : 'Nome do projeto'}
                </label>
                <input
                  autoFocus
                  value={inputVal}
                  onChange={(e) => setInputVal(e.target.value)}
                  placeholder="meu-projeto"
                  className="mb-3 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2.5 text-sm text-neutral-900 outline-none focus:border-[#388E3C] dark:border-[#3A3A3A] dark:bg-[#141414] dark:text-white"
                  required
                />
                {(modal.type === 'newProject' || modal.type === 'renameProject') && (
                  <div className="mb-4">
                    <label className="mb-1.5 block text-xs font-medium text-neutral-500 dark:text-[#9E9E9E]">
                      Link do site (apenas letras, números, pontos e traços)
                    </label>
                    <div className="flex items-center overflow-hidden rounded-lg border border-neutral-300 bg-white dark:border-[#3A3A3A] dark:bg-[#141414]">
                      <span className="border-r border-neutral-200 bg-neutral-50 px-2.5 py-2.5 font-mono text-xs text-neutral-500 dark:border-[#2C2C2C] dark:bg-[#1B1B1B] dark:text-[#8E8E8E]">
                        /
                      </span>
                      <input
                        value={inputDesc}
                        onChange={(e) => setInputDesc(e.target.value.replace(/[^a-zA-Z0-9.-]/g, ''))}
                        placeholder={inputVal ? inputVal.replace(/[^a-zA-Z0-9.-]+/g, '-') : 'nome-do-site'}
                        className="min-w-0 flex-1 bg-transparent px-3 py-2.5 font-mono text-sm text-neutral-900 outline-none dark:text-white"
                      />
                    </div>
                  </div>
                )}
                {(modal.type === 'newProject' || modal.type === 'exportGithub') && (
                  <label className="mb-5 flex items-center gap-2 text-sm text-neutral-700 dark:text-[#CCCCCC]">
                    <input
                      type="checkbox"
                      checked={inputPrivate}
                      onChange={(e) => setInputPrivate(e.target.checked)}
                      className="h-4 w-4 accent-[#388E3C]"
                    />
                    {modal.type === 'exportGithub' ? 'Repositório privado' : 'Projeto privado'}
                  </label>
                )}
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
                  modal.type === 'deleteProject' ? 'bg-red-600 hover:bg-red-500' : 'bg-[#388E3C] hover:bg-[#43A047]'
                }`}
              >
                {modal.type === 'deleteProject' ? 'Excluir' : modal.type === 'exportGithub' ? 'Exportar' : 'Confirmar'}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
