import { transform } from 'sucrase';

export interface HostedFileEntry {
  path: string;
  kind: 'f' | 'd';
  content: string;
  encoding?: 'utf8' | 'base64';
  mime?: string;
}

export type ProjectKind = 'react' | 'vue' | 'three' | 'babylon' | 'vite' | 'html' | 'api' | 'files';

export interface ProjectDetection {
  kind: ProjectKind;
  label: string;
  entryHtml: string | null;
  entryModule: string | null;
  rootDir: string;
  deps: Record<string, string>;
  aliases: Record<string, string>;
  hostable: boolean;
  isTailwindV4: boolean;
  hasApi: boolean;
  apiDir: string;
  apiRoutes: string[];
  apiEntry: string | null;
  pkgEnv: Record<string, string>;
  pkgType: 'module' | 'commonjs';
}

export const CODE_EXTS = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue']);
const API_EXTS = new Set(['js', 'mjs', 'cjs', 'ts']);
const ASSET_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'avif',
  'mp3', 'wav', 'ogg', 'm4a', 'mp4', 'webm', 'glb', 'gltf', 'wasm', 'pdf',
  'woff', 'woff2', 'ttf', 'otf', 'bin', 'hdr', 'exr',
]);
const RESOLVE_EXTS = [
  '.tsx', '.ts', '.jsx', '.js', '.mjs', '.vue',
  '/index.tsx', '/index.ts', '/index.jsx', '/index.js', '/index.vue',
];

export function normPath(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

export function dirOf(p: string): string {
  const n = normPath(p);
  const idx = n.lastIndexOf('/');
  return idx <= 0 ? '/' : n.slice(0, idx);
}

export function extOf(p: string): string {
  const clean = (p.split(/[?#]/)[0] ?? '').split('/').pop() ?? '';
  const idx = clean.lastIndexOf('.');
  return idx > 0 ? clean.slice(idx + 1).toLowerCase() : '';
}

export function resolveRelPath(fromDir: string, target: string): string {
  if (target.startsWith('/')) return normPath(target);
  return normPath((fromDir === '/' ? '' : fromDir) + '/' + target);
}

export function decodeDataUrlOrText(content: string): { buffer: Buffer; isBase64: boolean } {
  if (content.startsWith('data:')) {
    const commaIdx = content.indexOf(',');
    if (commaIdx !== -1) {
      const header = content.slice(0, commaIdx);
      const body = content.slice(commaIdx + 1);
      if (header.includes(';base64')) {
        return { buffer: Buffer.from(body, 'base64'), isBase64: true };
      }
      return { buffer: Buffer.from(decodeURIComponent(body), 'utf8'), isBase64: false };
    }
  }
  return { buffer: Buffer.from(content, 'utf8'), isBase64: false };
}

export function guessMime(path: string): string {
  const e = extOf(path);
  const map: Record<string, string> = {
    html: 'text/html; charset=utf-8',
    htm: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'application/javascript; charset=utf-8',
    mjs: 'application/javascript; charset=utf-8',
    cjs: 'application/javascript; charset=utf-8',
    jsx: 'application/javascript; charset=utf-8',
    ts: 'application/javascript; charset=utf-8',
    tsx: 'application/javascript; charset=utf-8',
    vue: 'application/javascript; charset=utf-8',
    json: 'application/json; charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    ico: 'image/x-icon',
    avif: 'image/avif',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    m4a: 'audio/mp4',
    mp4: 'video/mp4',
    webm: 'video/webm',
    glb: 'model/gltf-binary',
    gltf: 'model/gltf+json',
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    otf: 'font/otf',
    wasm: 'application/wasm',
    pdf: 'application/pdf',
    txt: 'text/plain; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    xml: 'application/xml; charset=utf-8',
  };
  return map[e] ?? 'application/octet-stream';
}

function parseJsonSafe(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const decoded = decodeDataUrlOrText(raw).buffer.toString('utf8');
    return JSON.parse(decoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function resolveExistingFile(fileSet: Set<string>, rawTarget: string | undefined): string | null {
  if (!rawTarget || typeof rawTarget !== 'string') return null;
  const cleaned = normPath(rawTarget.trim().replace(/^\.\//, ''));
  if (fileSet.has(cleaned)) return cleaned;
  for (const suffix of ['.js', '.mjs', '.cjs', '.ts', '/index.js', '/index.ts']) {
    if (fileSet.has(cleaned + suffix)) return cleaned + suffix;
  }
  return null;
}

export function detectProject(files: HostedFileEntry[], extraPaths: string[] = []): ProjectDetection {
  const byPath = new Map<string, HostedFileEntry>();
  for (const f of files) {
    if (f.kind === 'f') byPath.set(normPath(f.path), f);
  }
  const allPathSet = new Set<string>(byPath.keys());
  for (const ep of extraPaths) allPathSet.add(normPath(ep));
  const paths = Array.from(allPathSet);

  const pkg = parseJsonSafe(byPath.get('/package.json')?.content);
  const deps: Record<string, string> = {};
  for (const key of ['dependencies', 'devDependencies'] as const) {
    const bag = pkg?.[key];
    if (bag && typeof bag === 'object') {
      for (const [k, v] of Object.entries(bag as Record<string, unknown>)) {
        if (typeof v === 'string') deps[k] = v;
      }
    }
  }

  const pkgType: 'module' | 'commonjs' = pkg?.type === 'module' ? 'module' : 'commonjs';
  const gitxCfg = (pkg?.gitx && typeof pkg.gitx === 'object' ? pkg.gitx : pkg?.config && typeof pkg.config === 'object' ? pkg.config : {}) as Record<string, unknown>;
  const pkgEnv: Record<string, string> = {};
  if (gitxCfg.env && typeof gitxCfg.env === 'object') {
    for (const [k, v] of Object.entries(gitxCfg.env as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        pkgEnv[k] = String(v);
      }
    }
  }

  const aliases: Record<string, string> = {};
  const tsconfig = parseJsonSafe(byPath.get('/tsconfig.json')?.content);
  const co = tsconfig?.['compilerOptions'] as Record<string, unknown> | undefined;
  const tsPaths = co?.['paths'] as Record<string, unknown> | undefined;
  if (tsPaths && typeof tsPaths === 'object') {
    for (const [k, v] of Object.entries(tsPaths)) {
      const target = Array.isArray(v) && typeof v[0] === 'string' ? v[0] : '';
      if (k.endsWith('/*') && target.endsWith('/*')) {
        const cleanTarget = target.slice(0, -1).replace(/^\.\//, '');
        aliases[k.slice(0, -1)] = cleanTarget ? `/${cleanTarget}` : '/';
      }
    }
  }
  const viteCfgPath = paths.find((p) => /^\/vite\.config\.(ts|js|mjs|cjs)$/.test(p));
  if (viteCfgPath) {
    const cfgRaw = byPath.get(viteCfgPath)?.content ?? '';
    if (/['"]@['"]\s*:\s*path\.resolve\([^)]*['"]\.\/src['"]\)/.test(cfgRaw)) {
      aliases['@/'] = '/src/';
    } else if (/['"]@['"]\s*:\s*path\.resolve\([^)]*['"]\.['"]\)/.test(cfgRaw)) {
      aliases['@/'] = '/';
    }
  }
  if (!aliases['@/']) {
    aliases['@/'] = paths.some((p) => p.startsWith('/src/')) ? '/src/' : '/';
  }

  let rootDir = '/';
  let entryHtml: string | null = allPathSet.has('/index.html') ? '/index.html' : null;
  if (!entryHtml && allPathSet.has('/dist/index.html')) {
    entryHtml = '/dist/index.html';
    rootDir = '/dist';
  } else if (!entryHtml && allPathSet.has('/build/index.html')) {
    entryHtml = '/build/index.html';
    rootDir = '/build';
  } else if (!entryHtml && allPathSet.has('/out/index.html')) {
    entryHtml = '/out/index.html';
    rootDir = '/out';
  } else if (!entryHtml && allPathSet.has('/public/index.html')) {
    entryHtml = '/public/index.html';
  }

  const configuredApiDir = typeof gitxCfg.apiDir === 'string' && gitxCfg.apiDir.trim()
    ? normPath(gitxCfg.apiDir.trim())
    : '/api';
  const apiPrefixes = Array.from(new Set([configuredApiDir, '/api', '/src/api']));
  const apiRoutes = paths
    .filter((p) => {
      const matchedPrefix = apiPrefixes.find((pref) => p.startsWith(pref + '/'));
      if (!matchedPrefix) return false;
      const base = p.split('/').pop() ?? '';
      if (base.startsWith('_') || base.endsWith('.d.ts')) return false;
      return API_EXTS.has(extOf(p));
    })
    .sort();

  const hasReact = Boolean(deps['react']) || paths.some((p) => extOf(p) === 'tsx' || extOf(p) === 'jsx');
  const hasVue = Boolean(deps['vue']) || paths.some((p) => extOf(p) === 'vue');
  const hasBabylon = Boolean(deps['@babylonjs/core']);
  const hasThree = Boolean(deps['three']) || paths.some((p) => {
    const entry = byPath.get(p);
    if (!entry || !CODE_EXTS.has(extOf(p))) return false;
    const text = decodeDataUrlOrText(entry.content).buffer.toString('utf8');
    return /from\s+["']three(?:\/|["'])/.test(text);
  });
  const hasVite = Boolean(deps['vite']) || Boolean(viteCfgPath);

  const hasFrontendSignals = Boolean(entryHtml || hasReact || hasVue || hasBabylon || hasThree || hasVite);

  // Resolve package.json backend entry (e.g. main, scripts.start, gitx.entry) without needing vercel.json
  const scriptsBag = pkg?.scripts && typeof pkg.scripts === 'object' ? (pkg.scripts as Record<string, unknown>) : {};
  const startScript = typeof scriptsBag.start === 'string' ? scriptsBag.start : '';
  const startMatch = startScript.match(/(?:^|[;&|]\s*)(?:node|tsx|ts-node|nodemon)\s+([^\s;&|]+)/);
  const candidateEntries: Array<string | null> = [
    typeof gitxCfg.entry === 'string' ? resolveExistingFile(allPathSet, gitxCfg.entry) : null,
    startMatch?.[1] ? resolveExistingFile(allPathSet, startMatch[1]) : null,
    typeof pkg?.main === 'string' ? resolveExistingFile(allPathSet, pkg.main) : null,
  ];
  if (!hasFrontendSignals) {
    candidateEntries.push(
      resolveExistingFile(allPathSet, '/server.ts'),
      resolveExistingFile(allPathSet, '/server.js'),
      resolveExistingFile(allPathSet, '/index.ts'),
      resolveExistingFile(allPathSet, '/index.js'),
      resolveExistingFile(allPathSet, '/app.ts'),
      resolveExistingFile(allPathSet, '/app.js'),
      resolveExistingFile(allPathSet, '/src/server.ts'),
      resolveExistingFile(allPathSet, '/src/server.js'),
      resolveExistingFile(allPathSet, '/src/index.ts'),
      resolveExistingFile(allPathSet, '/src/index.js'),
    );
  }
  const hasServerDep = Boolean(deps['express'] || deps['fastify'] || deps['koa'] || deps['hono'] || deps['cors']);
  const rawApiEntry = candidateEntries.find((c): c is string => Boolean(c)) ?? null;
  const apiEntry =
    rawApiEntry &&
    (hasServerDep || !hasFrontendSignals || Boolean(gitxCfg.entry || startMatch?.[1])) &&
    !/\.(tsx|jsx|vue)$/i.test(rawApiEntry)
      ? rawApiEntry
      : null;

  const hasApi = apiRoutes.length > 0 || Boolean(apiEntry);

  const entryCandidates = [
    '/src/main.tsx', '/src/main.ts', '/src/main.jsx', '/src/main.js',
    '/src/index.tsx', '/src/index.ts', '/src/index.jsx', '/src/index.js',
    '/src/App.tsx', '/src/App.jsx', '/src/App.vue', '/main.ts', '/main.js', '/app.js',
  ];
  const rawEntryModule = entryCandidates.find((c) => allPathSet.has(c)) ?? null;
  const entryModule =
    rawEntryModule && (hasFrontendSignals || !hasApi || rawEntryModule !== apiEntry)
      ? rawEntryModule
      : null;

  const cssHasV4 = Array.from(byPath.values()).some((f) => {
    const ext = extOf(f.path);
    if (ext !== 'css' && ext !== 'vue') return false;
    const text = decodeDataUrlOrText(f.content).buffer.toString('utf8');
    return /@import\s+["']tailwindcss["']|@theme\b|@custom-variant\b|@utility\b/.test(text);
  });
  const twDepVer = cleanVer(deps['tailwindcss'], '');
  const isTailwindV4 =
    Boolean(deps['@tailwindcss/vite']) ||
    Boolean(deps['@tailwindcss/postcss']) ||
    twDepVer.startsWith('4.') ||
    cssHasV4;

  let kind: ProjectKind = 'files';
  let label = 'Arquivos';
  if (hasVue) { kind = 'vue'; label = 'Vue.js'; }
  else if (hasReact) { kind = 'react'; label = 'React'; }
  else if (hasBabylon) { kind = 'babylon'; label = 'Babylon.js'; }
  else if (hasThree) { kind = 'three'; label = 'Three.js'; }
  else if (hasVite) { kind = 'vite'; label = 'Vite'; }
  else if (entryHtml) { kind = 'html'; label = 'HTML'; }
  else if (hasApi) { kind = 'api'; label = 'API Serverless'; }

  return {
    kind,
    label,
    entryHtml,
    entryModule,
    rootDir,
    deps,
    aliases,
    hostable: Boolean(entryHtml || entryModule || hasApi),
    isTailwindV4,
    hasApi,
    apiDir: configuredApiDir,
    apiRoutes,
    apiEntry,
    pkgEnv,
    pkgType,
  };
}

export function resolveModulePath(
  fromPath: string,
  spec: string,
  fileSet: Set<string>,
  aliases: Record<string, string>,
): string | null {
  const candidatesToTry: string[] = [];
  let aliased = false;
  for (const [prefix, target] of Object.entries(aliases)) {
    if (spec.startsWith(prefix)) {
      const rest = spec.slice(prefix.length);
      candidatesToTry.push((target.endsWith('/') ? target : target + '/') + rest);
      if (prefix === '@/' && target !== '/src/') candidatesToTry.push('/src/' + rest);
      if (prefix === '@/' && target !== '/') candidatesToTry.push('/' + rest);
      aliased = true;
      break;
    }
  }
  if (!aliased) {
    if (!spec.startsWith('.') && !spec.startsWith('/')) return null;
    candidatesToTry.push(spec);
  }

  for (const cand of candidatesToTry) {
    const clean = cand.split(/[?#]/)[0] ?? '';
    const resolved = resolveRelPath(dirOf(fromPath), clean);
    if (fileSet.has(resolved)) return resolved;
    for (const suffix of RESOLVE_EXTS) {
      if (fileSet.has(resolved + suffix)) return resolved + suffix;
    }
    if (clean.startsWith('/')) {
      const pubResolved = normPath('/public' + resolved);
      if (fileSet.has(pubResolved)) return resolved;
    }
  }

  return resolveRelPath(dirOf(fromPath), (candidatesToTry[0] ?? spec).split(/[?#]/)[0] ?? '');
}

export function rewriteImports(
  code: string,
  fromPath: string,
  basePath: string,
  fileSet: Set<string>,
  aliases: Record<string, string>,
): string {
  const base = basePath.replace(/\/+$/, '');
  const toUrl = (spec: string): string => {
    const target = resolveModulePath(fromPath, spec, fileSet, aliases);
    if (!target) return spec;
    const e = extOf(target);
    const encodedPath = target.split('/').map(encodeURIComponent).join('/');
    if (/[?&]raw(?:[=&]|$)/.test(spec)) return `${base}${encodedPath}?text=1`;
    if (/[?&]url(?:[=&]|$)/.test(spec)) return `${base}${encodedPath}?url=1`;
    if (e === 'css' || e === 'json') return `${base}${encodedPath}?import=1`;
    if (ASSET_EXTS.has(e)) return `${base}${encodedPath}?url=1`;
    if (CODE_EXTS.has(e)) return `${base}${encodedPath}?module=1`;
    return `${base}${encodedPath}`;
  };

  let out = code.replace(
    /((?:import|export)\s+(?:[^"'`]*?\s+from\s+)?)(["'])([^"']+)\2/g,
    (m, pre: string, q: string, spec: string) => {
      if (/^(https?:|data:|blob:)/.test(spec)) return m;
      return `${pre}${q}${toUrl(spec)}${q}`;
    },
  );
  out = out.replace(/import\(\s*(["'])([^"']+)\1\s*\)/g, (m, q: string, spec: string) => {
    if (/^(https?:|data:|blob:)/.test(spec)) return m;
    return `import(${q}${toUrl(spec)}${q})`;
  });
  return out;
}

export function transpileModule(
  path: string,
  source: string,
  basePath: string,
  fileSet: Set<string>,
  aliases: Record<string, string>,
): string {
  const e = extOf(path);
  let js = source;
  if (e === 'tsx' || e === 'jsx' || e === 'ts') {
    const transforms: ('typescript' | 'jsx')[] = [];
    if (e === 'ts' || e === 'tsx') transforms.push('typescript');
    if (e === 'jsx' || e === 'tsx') transforms.push('jsx');
    js = transform(source, {
      transforms,
      jsxRuntime: 'automatic',
      production: true,
      disableESTransforms: true,
    }).code;
  }
  const normalizedBase = basePath.endsWith('/') ? basePath : basePath + '/';
  const envShim = `const __gitxEnv = { MODE: "production", DEV: false, PROD: true, SSR: false, BASE_URL: ${JSON.stringify(normalizedBase)} };\n`;
  js = js.replace(/\bimport\.meta\.env\b/g, '__gitxEnv');
  return envShim + rewriteImports(js, path, basePath, fileSet, aliases);
}

export function cssToJsModule(css: string, id: string): string {
  const isTw = /@import\s+["']tailwindcss["']|@theme\b|@custom-variant\b|@utility\b|@apply\b/.test(css);
  return `(() => {
  const id = ${JSON.stringify('gitx-css:' + id)};
  let el = document.getElementById(id);
  if (!el) {
    el = document.createElement('style');
    el.id = id;
    ${isTw ? `el.setAttribute('type', 'text/tailwindcss');` : ''}
    document.head.appendChild(el);
  }
  el.textContent = ${JSON.stringify(css)};
})();
export default ${JSON.stringify(css)};`;
}

export function rewriteCssAssets(css: string, path: string, basePath: string): string {
  return css.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (original, _quote: string, ref: string) => {
    if (/^(https?:|data:|blob:|\/\/|#)/i.test(ref)) return original;
    const target = resolveRelPath(dirOf(path), ref.trim());
    const url = basePath.replace(/\/$/, '') + target.split('/').map(encodeURIComponent).join('/');
    return `url(${JSON.stringify(url)})`;
  });
}

const cleanVer = (v: string | undefined, fallback: string) => {
  const m = (v ?? '').match(/\d+\.\d+\.\d+|\d+\.\d+|\d+/);
  return m ? m[0] : fallback;
};

export function buildImportMap(
  det: ProjectDetection,
  extraSpecifiers: string[],
  basePath: string,
): { imports: Record<string, string> } {
  const imports: Record<string, string> = {};
  const base = basePath.replace(/\/+$/, '');
  for (const [prefix, target] of Object.entries(det.aliases)) {
    imports[prefix] = `${base}${target}`;
  }

  const hasReact =
    det.kind === 'react' ||
    Boolean(det.deps['react']) ||
    extraSpecifiers.some((s) => s === 'react' || s.startsWith('react/') || s === 'react-dom' || s.startsWith('react-dom/'));
  const hasVue =
    det.kind === 'vue' ||
    Boolean(det.deps['vue']) ||
    extraSpecifiers.some((s) => s === 'vue' || s.startsWith('vue/') || s === 'vue-router' || s === 'pinia');

  const reactVer = cleanVer(det.deps['react'], '19.0.1');
  const reactDeps = `?deps=react@${reactVer},react-dom@${reactVer}`;
  const vueVer = cleanVer(det.deps['vue'], '3.5.13');
  const vueDeps = `?deps=vue@${vueVer}`;

  const hasBabylon = Boolean(det.deps['@babylonjs/core']);
  const babylonVer = cleanVer(det.deps['@babylonjs/core'], '');
  const sharedDepParts: string[] = [];
  if (hasReact) sharedDepParts.push(`react@${reactVer}`, `react-dom@${reactVer}`);
  else if (hasVue) sharedDepParts.push(`vue@${vueVer}`);
  if (hasBabylon && babylonVer) sharedDepParts.push(`@babylonjs/core@${babylonVer}`);
  const sharedDeps = sharedDepParts.length ? `?deps=${sharedDepParts.join(',')}` : '';

  const add = (pkg: string, ver?: string) => {
    if (imports[pkg]) return;
    const isUrlQuery = /[?&]url(?:[=&]|$)/.test(pkg);
    const isRawQuery = /[?&]raw(?:[=&]|$)/.test(pkg);
    if (isUrlQuery || isRawQuery) {
      const cleanSpec = pkg.split(/[?#]/)[0] ?? pkg;
      const qParts = cleanSpec.startsWith('@') ? cleanSpec.split('/').slice(0, 2) : cleanSpec.split('/').slice(0, 1);
      const qRoot = qParts.join('/');
      const qSub = cleanSpec.slice(qRoot.length);
      const qPinned = cleanVer(ver ?? det.deps[qRoot], '');
      const cdnAsset = `https://cdn.jsdelivr.net/npm/${qRoot}${qPinned ? '@' + qPinned : ''}${qSub}`;
      imports[pkg] = `${base}/${isUrlQuery ? '__gitx_url' : '__gitx_raw'}?u=${encodeURIComponent(cdnAsset)}`;
      return;
    }

    if (pkg === 'react') {
      imports['react'] = `https://esm.sh/react@${reactVer}`;
      imports['react/jsx-runtime'] = `https://esm.sh/react@${reactVer}/jsx-runtime`;
      imports['react/jsx-dev-runtime'] = `https://esm.sh/react@${reactVer}/jsx-dev-runtime`;
      return;
    }
    if (pkg === 'react-dom' || pkg === 'react-dom/client') {
      imports['react-dom'] = `https://esm.sh/react-dom@${reactVer}${reactDeps}`;
      imports['react-dom/client'] = `https://esm.sh/react-dom@${reactVer}/client${reactDeps}`;
      return;
    }
    if (pkg === 'vue' || pkg.startsWith('vue/')) {
      imports['vue'] = `https://esm.sh/vue@${vueVer}`;
      imports['vue/'] = `https://esm.sh/vue@${vueVer}/`;
      imports['@vue/runtime-dom'] = `https://esm.sh/@vue/runtime-dom@${vueVer}`;
      imports['@vue/shared'] = `https://esm.sh/@vue/shared@${vueVer}`;
      return;
    }
    if (pkg === 'three' || pkg.startsWith('three/')) {
      const v = cleanVer(det.deps['three'], '0.170.0');
      imports['three'] = `https://esm.sh/three@${v}`;
      imports['three/addons/'] = `https://esm.sh/three@${v}/examples/jsm/`;
      imports['three/examples/jsm/'] = `https://esm.sh/three@${v}/examples/jsm/`;
      if (pkg !== 'three' && !imports[pkg]) {
        const sub = pkg.replace(/^three\/addons\//, 'examples/jsm/').replace(/^three\//, '');
        imports[pkg] = `https://esm.sh/three@${v}/${sub}`;
      }
      return;
    }

    const parts = pkg.startsWith('@') ? pkg.split('/').slice(0, 2) : pkg.split('/').slice(0, 1);
    const rootPkg = parts.join('/');
    const sub = pkg.slice(rootPkg.length);
    const pinned = cleanVer(ver ?? det.deps[rootPkg], '');
    let depSuffix = '';
    if (rootPkg !== 'react' && rootPkg !== 'react-dom') {
      if (rootPkg === '@babylonjs/core') {
        depSuffix = hasReact ? reactDeps : '';
      } else if (sharedDeps) {
        depSuffix = sharedDeps;
      }
    }

    const pkgBase = `https://esm.sh/${rootPkg}${pinned ? '@' + pinned : ''}`;
    imports[pkg] = `${pkgBase}${sub}${depSuffix}`;

    // Provide prefix mapping for subpath-heavy packages (e.g. @babylonjs/*, motion/*) without trailing query string
    if (!sub && !imports[rootPkg + '/'] && rootPkg !== 'react' && rootPkg !== 'react-dom') {
      imports[rootPkg + '/'] = `${pkgBase}/`;
    }
  };

  if (hasReact) {
    add('react');
    add('react-dom/client');
  }
  if (hasVue) {
    add('vue');
  }
  if (det.kind === 'three') add('three');

  for (const [k, v] of Object.entries(det.deps)) {
    if (/^(vite|typescript|eslint|prettier|vue-tsc|@types\/|@vitejs\/|@tailwindcss\/|tailwindcss|postcss|autoprefixer)/.test(k)) continue;
    add(k, v);
  }
  for (const spec of extraSpecifiers) add(spec);
  return { imports };
}

function buildRuntimeShimScript(base: string, rewriteBundleApi: boolean): string {
  const cleanBase = base.endsWith('/') ? base : base + '/';
  return `<script>
(function(){
  if (!window.process) window.process = { env: { NODE_ENV: "production" } };
  var BASE = ${JSON.stringify(cleanBase)};
  var PREFIX = BASE === "/" ? "" : BASE.slice(0, -1);
  var REWRITE_API = ${rewriteBundleApi ? 'true' : 'false'};
  function rewriteRootUrl(val) {
    if (!PREFIX || typeof val !== "string") return val;
    if (val.charAt(0) !== "/" || val.charAt(1) === "/") return val;
    if (val.indexOf(BASE) === 0 || val === PREFIX) return val;
    if (val === "/ws") return val;
    if (val.indexOf("/api/") === 0 || val === "/api") {
      return REWRITE_API ? PREFIX + val : val;
    }
    return PREFIX + val;
  }
  if (PREFIX) {
    var origFetch = window.fetch;
    if (origFetch) {
      window.fetch = function(input, init) {
        if (typeof input === "string") input = rewriteRootUrl(input);
        else if (input instanceof URL && input.origin === window.location.origin) {
          input = new URL(rewriteRootUrl(input.pathname) + input.search + input.hash, window.location.origin);
        }
        return origFetch.call(this, input, init);
      };
    }
    var origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url) {
      var args = Array.prototype.slice.call(arguments);
      if (typeof url === "string") args[1] = rewriteRootUrl(url);
      return origOpen.apply(this, args);
    };
    var OrigAudio = window.Audio;
    if (OrigAudio) {
      window.Audio = function(src) {
        return new OrigAudio(typeof src === "string" ? rewriteRootUrl(src) : src);
      };
      window.Audio.prototype = OrigAudio.prototype;
    }
    try {
      var imgDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
      if (imgDesc && imgDesc.set) {
        Object.defineProperty(HTMLImageElement.prototype, "src", {
          configurable: true,
          get: imgDesc.get,
          set: function(v) { return imgDesc.set.call(this, typeof v === "string" ? rewriteRootUrl(v) : v); }
        });
      }
      var mediaDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
      if (mediaDesc && mediaDesc.set) {
        Object.defineProperty(HTMLMediaElement.prototype, "src", {
          configurable: true,
          get: mediaDesc.get,
          set: function(v) { return mediaDesc.set.call(this, typeof v === "string" ? rewriteRootUrl(v) : v); }
        });
      }
    } catch (_) {}
  }

  var capturedErrors = [];
  function showFallbackIfEmpty() {
    if (!capturedErrors.length) return;
    var root = document.getElementById("root") || document.getElementById("app");
    if (root && root.childElementCount > 0) return;
    var box = document.getElementById("__gitx_runtime_err");
    if (!box) {
      box = document.createElement("div");
      box.id = "__gitx_runtime_err";
      box.style.cssText = "position:fixed;inset:16px;z-index:2147483647;max-width:680px;margin:auto;height:fit-content;background:#18181b;color:#f4f4f5;border:1px solid #ef4444;border-radius:12px;padding:18px;font-family:ui-monospace,monospace;font-size:12px;box-shadow:0 20px 50px rgba(0,0,0,.7);overflow:auto;max-height:80vh";
      document.body && document.body.appendChild(box);
    }
    box.innerHTML = "<div style='font-weight:700;color:#f87171;margin-bottom:8px;font-family:sans-serif;font-size:14px'>Erro ao iniciar aplicação</div>"
      + capturedErrors.slice(0, 5).map(function(e){ return "<div style='padding:6px 0;border-top:1px solid #27272a;white-space:pre-wrap;word-break:break-word'></div>"; }).join("");
    var rows = box.querySelectorAll("div");
    for (var i = 0; i < Math.min(capturedErrors.length, 5); i++) {
      rows[i + 1].textContent = capturedErrors[i];
    }
  }
  window.addEventListener("error", function(ev) {
    var msg = (ev && ev.message) || "Erro desconhecido";
    if (ev && ev.filename) msg += " (" + ev.filename + ")";
    capturedErrors.push(msg);
    setTimeout(showFallbackIfEmpty, 600);
  });
  window.addEventListener("unhandledrejection", function(ev) {
    var r = ev && ev.reason;
    capturedErrors.push((r && (r.message || String(r))) || "Promise rejeitada");
    setTimeout(showFallbackIfEmpty, 600);
  });
})();
</script>`;
}

export function buildHtmlEntry(opts: {
  det: ProjectDetection;
  rawHtml: string | null;
  basePath: string;
  extraSpecifiers: string[];
  needsTailwind: boolean;
  projectName: string;
}): string {
  const { det, rawHtml, basePath, extraSpecifiers, needsTailwind, projectName } = opts;
  const base = basePath.endsWith('/') ? basePath : basePath + '/';
  const needsImportMap =
    det.kind === 'react' ||
    det.kind === 'vue' ||
    det.kind === 'three' ||
    det.kind === 'babylon' ||
    det.kind === 'vite' ||
    extraSpecifiers.length > 0;
  const importMapTag = needsImportMap
    ? `<script type="importmap">${JSON.stringify(buildImportMap(det, extraSpecifiers, base)).replace(/</g, '\\u003c')}</script>`
    : '';

  const hasTailwindTag = (rawHtml ?? '').includes('tailwindcss');
  const twTag = !hasTailwindTag && (det.isTailwindV4 || needsTailwind)
    ? det.isTailwindV4
      ? `<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>`
      : `<script src="https://cdn.tailwindcss.com"></script>`
    : '';

  const baseTag = `<base href="${base}">`;
  const shimTag = buildRuntimeShimScript(base, det.hasApi);

  if (rawHtml !== null) {
    let html = rawHtml.replace(
      /(<script\b[^>]*type=["']module["'][^>]*\bsrc=["'])([^"']+)(["'][^>]*>)/gi,
      (_m, pre: string, src: string, post: string) => {
        if (/^(https?:|data:|blob:)/i.test(src)) return `${pre}${src}${post}`;
        const norm = src.startsWith('/') ? src.slice(1) : src;
        const sep = norm.includes('?') ? '&' : '?';
        return `${pre}${norm}${sep}module=1${post}`;
      },
    );
    html = html.replace(
      /((?:src|href|poster)\s*=\s*["'])\/(?!\/)([^"']*)(["'])/gi,
      (_m, pre: string, path: string, post: string) => `${pre}${base}${path}${post}`,
    );
    const inject = `${baseTag}\n${shimTag}\n${importMapTag}${twTag}`;
    if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}\n${inject}`);
    return `<!doctype html><html><head><meta charset="utf-8">${inject}</head><body>${html}</body></html>`;
  }

  const mod = det.entryModule ? det.entryModule.slice(1) + '?module=1' : '';
  let boot = '';
  let mountEl = '<div id="root"></div>';
  if (mod && /\/App\.vue$/i.test(det.entryModule ?? '')) {
    mountEl = '<div id="app"></div>';
    boot = `<script type="module">import { createApp } from "vue";import App from "./${mod}";createApp(App).mount("#app");</script>`;
  } else if (mod && /\/App\.(tsx|jsx)$/i.test(det.entryModule ?? '')) {
    boot = `<script type="module">import React from "react";import { createRoot } from "react-dom/client";import App from "./${mod}";createRoot(document.getElementById("root")).render(React.createElement(App));</script>`;
  } else if (mod) {
    boot = `${det.kind === 'vue' ? '<div id="app"></div>' : ''}<script type="module" src="./${mod}"></script>`;
  }
  const safeName = projectName.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeName}</title>${baseTag}${shimTag}${importMapTag}${twTag}</head><body>${mountEl}${boot}</body></html>`;
}

export function extractBareSpecifiers(files: HostedFileEntry[]): string[] {
  const specs = new Set<string>();
  const re = /(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"'./][^"']*)["']|import\(\s*["']([^"'./][^"']*)["']\s*\)/g;
  const BUILD_CONFIG_RE = /^\/(?:vite|postcss|tailwind|eslint|prettier|vitest|jest|babel|webpack|rollup)\.config\./i;
  for (const f of files) {
    if (f.kind !== 'f' || !CODE_EXTS.has(extOf(f.path)) || BUILD_CONFIG_RE.test(f.path)) continue;
    const text = decodeDataUrlOrText(f.content).buffer.toString('utf8');
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      const spec = m[1] || m[2];
      if (!spec || /^(https?:|data:|blob:|@\/)/.test(spec)) continue;
      specs.add(spec);
    }
  }
  return Array.from(specs);
}
