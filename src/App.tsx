import { Component, type ErrorInfo, type ReactNode, useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Folder,
  Github,
  LogIn,
  LogOut,
  Moon,
  RefreshCw,
  Settings,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  auth,
  createCloudProject,
  ensureUserProfile,
  loadSavedGithubKey,
  loginWithGoogle,
  logoutGoogle,
  testFirestoreConnection,
  upsertCloudFiles,
  type CloudFileNode,
  type CloudProject,
} from './lib/firebase';
import { realtime } from './lib/realtime';
import * as G from './lib/github';
import { ArquivosWorkspace } from './components/ArquivosWorkspace';
import { GithubWorkspace } from './components/GithubWorkspace';
import { GitXBrandEmblem } from './components/ZArchiverIcons';

export interface WorkspaceHeaderMeta {
  subtitle?: string;
  onBack?: (() => void) | null;
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Erro capturado pelo ErrorBoundary:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-[#141414] p-6 text-[#ECECEC]">
          <div className="max-w-md rounded-xl border border-[#2C2C2C] bg-[#1D1D1D] p-6">
            <h1 className="font-display text-lg font-semibold text-white">Algo deu errado</h1>
            <p className="mt-2 text-sm text-[#9E9E9E]">
              {this.state.error.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 rounded-lg bg-[#388E3C] px-4 py-2 text-xs font-semibold text-white hover:bg-[#43A047]"
            >
              Recarregar página
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  const [mode, setMode] = useState<'arquivos' | 'github'>('arquivos');
  const [dark, setDark] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [username, setUsername] = useState('usuario');
  const [githubConnected, setGithubConnected] = useState(() => Boolean(G.getToken()));
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);
  const [wsSnap, setWsSnap] = useState(() => realtime.getSnapshot());
  const [liveProgress, setLiveProgress] = useState<{ message: string; percent: number } | null>(null);
  const [clonedProject, setClonedProject] = useState<CloudProject | null>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [headerMeta, setHeaderMeta] = useState<WorkspaceHeaderMeta>({});
  const [settingsOpen, setSettingsOpen] = useState(false);

  const notify = useCallback((text: string, tone: 'ok' | 'err' = 'ok') => {
    setNotice({ text, tone });
    window.setTimeout(() => {
      setNotice((prev) => (prev?.text === text ? null : prev));
    }, 5000);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);

  useEffect(() => {
    void testFirestoreConnection();
    realtime.connect();
    const unsubStatus = realtime.subscribeStatus(() => setWsSnap({ ...realtime.getSnapshot() }));
    const unsubEvents = realtime.subscribeEvents((ev) => {
      if (ev.type === 'task:progress') {
        const pct = Number(ev.percent ?? 0);
        setLiveProgress({ message: String(ev.message || ''), percent: pct });
        if (pct >= 100) {
          window.setTimeout(() => setLiveProgress(null), 1800);
        }
      }
    });
    return () => {
      unsubStatus();
      unsubEvents();
    };
  }, []);

  useEffect(() => {
    return onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      if (!nextUser) {
        setUsername('Visitante');
        realtime.setIdentity('Visitante');
        return;
      }
      void (async () => {
        try {
          const [handle, idToken, savedKey] = await Promise.all([
            ensureUserProfile(nextUser),
            nextUser.getIdToken(),
            loadSavedGithubKey(nextUser.uid).catch(() => null),
          ]);
          setUsername(handle);
          realtime.setIdentity(handle, idToken);
          if (savedKey?.token && !G.getToken()) {
            G.setToken(savedKey.token);
            setGithubConnected(true);
          }

          // Automatically migrate any localStorage projects into the user's Google account
          try {
            const rawLocal = localStorage.getItem('gitx_local_projects_v1');
            const localProjects = rawLocal ? (JSON.parse(rawLocal) as CloudProject[]) : [];
            if (localProjects.length > 0) {
              let migrated = 0;
              for (const lp of localProjects) {
                const created = await createCloudProject({
                  ownerId: nextUser.uid,
                  ownerUsername: handle,
                  name: lp.name,
                  slug: lp.slug,
                  description: lp.description,
                  sourceRepo: lp.sourceRepo,
                  isPublic: Boolean(lp.isPublic),
                });
                const rawFiles = localStorage.getItem('gitx_local_files_v1_' + lp.id);
                const localFiles = rawFiles ? (JSON.parse(rawFiles) as CloudFileNode[]) : [];
                if (localFiles.length > 0) {
                  await upsertCloudFiles(
                    created.id,
                    nextUser.uid,
                    localFiles.map((f) => ({ path: f.path, kind: f.kind, content: f.content })),
                  );
                }
                localStorage.removeItem('gitx_local_files_v1_' + lp.id);
                migrated++;
              }
              localStorage.removeItem('gitx_local_projects_v1');
              if (migrated > 0) {
                setRefreshSignal((s) => s + 1);
                notify(`${migrated} projeto(s) salvo(s) na sua conta Google.`);
              }
            }
          } catch {
            // Keep local copy untouched if migration is interrupted
          }
        } catch {
          const fallback = nextUser.email?.split('@')[0] || 'usuario';
          setUsername(fallback);
        }
      })();
    });
  }, [notify]);

  const switchMode = (next: 'arquivos' | 'github') => {
    setHeaderMeta({});
    setMode(next);
    realtime.setMode(next);
  };

  const titleLabel = headerMeta.subtitle
    ? `Git X · ${headerMeta.subtitle}`
    : mode === 'arquivos'
      ? `Git X · ${user ? username : 'Arquivos'}`
      : 'Git X · GitHub';

  return (
    <AppErrorBoundary>
      <div className="flex h-[100dvh] flex-col overflow-hidden bg-white text-neutral-900 dark:bg-[#141414] dark:text-[#ECECEC]">
        {/* ZArchiver Green Top Bar */}
        <header className="flex h-14 shrink-0 items-center justify-between gap-2 bg-[#388E3C] px-2.5 text-white sm:gap-3 sm:px-4">
          {/* Left: Back (when nested) + Circular Emblem + Title */}
          <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-2.5">
            {headerMeta.onBack && (
              <button
                type="button"
                onClick={() => headerMeta.onBack?.()}
                aria-label="Voltar"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/15 text-white transition-colors hover:bg-white/25"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
            )}
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                if (headerMeta.onBack) headerMeta.onBack();
                else switchMode('arquivos');
              }}
              className="flex min-w-0 items-center gap-2 sm:gap-2.5"
            >
              <span className={headerMeta.onBack ? 'hidden sm:inline-flex' : 'inline-flex shrink-0'}>
                <GitXBrandEmblem />
              </span>
              <span className="truncate font-display text-[15px] font-semibold tracking-tight text-white sm:text-[17px]">
                {titleLabel}
              </span>
            </a>
          </div>

          {/* Right: Arquivos | GitHub Switcher + ZArchiver Action Icons */}
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <div
              role="tablist"
              aria-label="Alternar entre Arquivos e GitHub"
              className="inline-flex rounded-lg bg-black/20 p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'arquivos'}
                onClick={() => switchMode('arquivos')}
                className={`inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-md px-2 py-1.5 text-[11px] font-semibold transition-colors sm:gap-1.5 sm:px-3 sm:text-xs ${
                  mode === 'arquivos'
                    ? 'bg-white/25 text-white shadow-sm'
                    : 'text-white/75 hover:text-white'
                }`}
              >
                <Folder className="h-3.5 w-3.5 shrink-0" />
                Arquivos
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'github'}
                onClick={() => switchMode('github')}
                className={`inline-flex items-center gap-1 whitespace-nowrap shrink-0 rounded-md px-2 py-1.5 text-[11px] font-semibold transition-colors sm:gap-1.5 sm:px-3 sm:text-xs ${
                  mode === 'github'
                    ? 'bg-white/25 text-white shadow-sm'
                    : 'text-white/75 hover:text-white'
                }`}
              >
                <Github className="h-3.5 w-3.5 shrink-0" />
                GitHub
              </button>
            </div>

            <button
              type="button"
              onClick={() => setRefreshSignal((s) => s + 1)}
              aria-label="Atualizar lista"
              title="Atualizar"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/12 text-white transition-colors hover:bg-white/22"
            >
              <RefreshCw className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              aria-label="Configurações e Conta"
              title="Configurações, Google Cloud e WebSocket"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/12 text-white transition-colors hover:bg-white/22"
            >
              <Settings className="h-4 w-4" />
            </button>

            {user ? (
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                aria-label="Conta conectada"
                title={`@${username} — Gerenciar conta`}
                className="hidden h-9 items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full bg-white/12 px-3 text-xs font-medium text-white transition-colors hover:bg-white/22 sm:inline-flex"
              >
                <span>@{username}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  void loginWithGoogle().catch((err) =>
                    notify(err instanceof Error ? err.message : 'Falha no login Google.', 'err'),
                  );
                }}
                aria-label="Entrar com Google"
                title="Entrar com Google"
                className="inline-flex h-9 w-9 items-center justify-center gap-1.5 whitespace-nowrap shrink-0 rounded-full bg-white/15 text-xs font-semibold text-white transition-colors hover:bg-white/25 sm:w-auto sm:px-3"
              >
                <LogIn className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">Entrar</span>
              </button>
            )}
          </div>
        </header>

        {/* Live WebSocket Progress Strip (only when active transfer occurs) */}
        {liveProgress && (
          <div className="flex shrink-0 items-center justify-between bg-[#1F4F24] px-4 py-1 text-xs text-emerald-100 tabular-nums">
            <span className="truncate">{liveProgress.message}</span>
            <span className="shrink-0 font-mono">{liveProgress.percent}%</span>
          </div>
        )}

        {/* Toast Notification */}
        {notice && (
          <div
            role="status"
            onClick={() => setNotice(null)}
            className={`fixed bottom-20 left-3 right-3 z-50 cursor-pointer rounded-xl border px-4 py-3 text-sm font-medium shadow-xl sm:bottom-22 sm:left-auto sm:right-5 sm:max-w-sm ${
              notice.tone === 'err'
                ? 'border-red-500/40 bg-red-950 text-red-100'
                : 'border-[#388E3C]/60 bg-[#1E1E1E] text-[#E6F4EA]'
            }`}
          >
            {notice.text}
          </div>
        )}

        {/* Active Workspace (edge-to-edge full height) */}
        <main className="flex min-h-0 flex-1 flex-col">
          {mode === 'arquivos' ? (
            <ArquivosWorkspace
              user={user}
              username={username}
              githubConnected={githubConnected}
              refreshSignal={refreshSignal}
              onHeaderMetaChange={setHeaderMeta}
              onNotify={notify}
              onOpenGithubMode={() => switchMode('github')}
              externalProjectTrigger={clonedProject}
              onClearExternalProject={() => setClonedProject(null)}
            />
          ) : (
            <GithubWorkspace
              user={user}
              username={username}
              connected={githubConnected}
              refreshSignal={refreshSignal}
              onHeaderMetaChange={setHeaderMeta}
              onConnectionChange={setGithubConnected}
              onNotify={notify}
              onClonedToArquivos={(proj) => {
                setClonedProject(proj);
                switchMode('arquivos');
              }}
            />
          )}
        </main>

        {/* Settings / Google Cloud / WebSocket Modal */}
        {settingsOpen && (
          <div
            className="fixed inset-0 z-50 flex items-end justify-center bg-black/65 p-4 sm:items-center"
            onClick={() => setSettingsOpen(false)}
          >
            <div
              className="w-full max-w-md overflow-hidden rounded-xl border border-neutral-200 bg-white text-neutral-900 shadow-2xl dark:border-[#2E2E2E] dark:bg-[#1E1E1E] dark:text-[#ECECEC]"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between bg-[#388E3C] px-4 py-3 text-white">
                <h2 className="font-display text-sm font-semibold">Conta, Nuvem e Aparência</h2>
                <button
                  type="button"
                  onClick={() => setSettingsOpen(false)}
                  aria-label="Fechar"
                  className="rounded-full p-1 hover:bg-white/15"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="divide-y divide-neutral-200 p-2 text-sm dark:divide-[#2B2B2B]">
                <div className="flex items-center justify-between gap-3 px-3 py-3">
                  <div className="min-w-0">
                    <div className="font-medium">Google Cloud</div>
                    <div className="truncate text-xs text-neutral-500 dark:text-[#9E9E9E]">
                      {user ? `Conectado como @${username}` : 'Entre para sincronizar projetos e keys na nuvem'}
                    </div>
                  </div>
                  {user ? (
                    <button
                      type="button"
                      onClick={() => {
                        void logoutGoogle();
                        setSettingsOpen(false);
                      }}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-red-500/30 px-3 py-1.5 text-xs font-medium text-red-500 hover:bg-red-500/10"
                    >
                      <LogOut className="h-3.5 w-3.5" />
                      Sair
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setSettingsOpen(false);
                        void loginWithGoogle().catch((err) =>
                          notify(err instanceof Error ? err.message : 'Falha no login Google.', 'err'),
                        );
                      }}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#388E3C] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#43A047]"
                    >
                      <LogIn className="h-3.5 w-3.5" />
                      Entrar
                    </button>
                  )}
                </div>

                <div className="flex items-center justify-between gap-3 px-3 py-3">
                  <div>
                    <div className="font-medium">Sincronização WebSocket</div>
                    <div className="flex items-center gap-2 text-xs text-neutral-500 tabular-nums dark:text-[#9E9E9E]">
                      <span
                        className={`inline-block h-2 w-2 rounded-full ${
                          wsSnap.status === 'connected'
                            ? 'bg-emerald-500'
                            : wsSnap.status === 'reconnecting' || wsSnap.status === 'connecting'
                              ? 'bg-amber-500 animate-pulse'
                              : 'bg-red-500'
                        }`}
                      />
                      <span>
                        {wsSnap.status === 'connected'
                          ? `Conectado${wsSnap.latencyMs ? ` · ${wsSnap.latencyMs}ms` : ''}`
                          : 'Reconectando...'}
                      </span>
                    </div>
                  </div>
                  <div className="inline-flex items-center gap-1.5 text-xs text-neutral-500 tabular-nums dark:text-[#9E9E9E]">
                    <Users className="h-3.5 w-3.5" />
                    {wsSnap.peers.length} online
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3 px-3 py-3">
                  <div>
                    <div className="font-medium">Tema da interface</div>
                    <div className="text-xs text-neutral-500 dark:text-[#9E9E9E]">
                      {dark ? 'Modo escuro ZArchiver' : 'Modo claro'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDark((d) => !d)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-300 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:border-[#3A3A3A] dark:hover:bg-[#2A2A2A]"
                  >
                    {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
                    {dark ? 'Tema claro' : 'Tema escuro'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </AppErrorBoundary>
  );
}
