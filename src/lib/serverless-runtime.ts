import vm from 'node:vm';
import path from 'node:path';
import crypto from 'node:crypto';
import url from 'node:url';
import querystring from 'node:querystring';
import util from 'node:util';
import events from 'node:events';
import stream from 'node:stream';
import zlib from 'node:zlib';
import { Buffer } from 'node:buffer';
import dns from 'node:dns/promises';
import net from 'node:net';
import type express from 'express';
import { transform } from 'sucrase';
import {
  decodeDataUrlOrText,
  dirOf,
  extOf,
  normPath,
  resolveRelPath,
  type HostedFileEntry,
  type ProjectDetection,
} from './hosting-runtime.ts';

const API_FILE_RE = /\.(?:js|mjs|cjs|ts)$/i;
const MAX_PKG_BYTES = 2 * 1024 * 1024;
const SANDBOX_SYNC_TIMEOUT_MS = 2500;
const SANDBOX_ASYNC_TIMEOUT_MS = 10000;

const externalPkgCache = new Map<string, string>();

const BLOCKED_MODULES = new Set([
  'child_process', 'node:child_process',
  'worker_threads', 'node:worker_threads',
  'vm', 'node:vm',
  'inspector', 'node:inspector',
  'cluster', 'node:cluster',
  'v8', 'node:v8',
  'dgram', 'node:dgram',
  'net', 'node:net',
  'tls', 'node:tls',
  'dns', 'node:dns',
  'os', 'node:os',
  'module', 'node:module',
  'process', 'node:process',
]);

function isPrivateOrBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4) return true;
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    const lower = clean.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true;
    return false;
  }
  return true;
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('URL inválida.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Apenas URLs http/https são permitidas.');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('Host local ou interno bloqueado.');
  }
  if (net.isIP(host)) {
    if (isPrivateOrBlockedIp(host)) throw new Error('Endereço IP privado bloqueado.');
    return parsed;
  }
  const resolved = await dns.lookup(host, { all: true }).catch(() => []);
  if (!resolved.length) {
    throw new Error(`Não foi possível resolver o host: ${host}`);
  }
  for (const r of resolved) {
    if (isPrivateOrBlockedIp(r.address)) {
      throw new Error('Endereço IP de destino bloqueado.');
    }
  }
  return parsed;
}

async function sandboxFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  let currentUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  let currentInit: RequestInit = {
    ...(input instanceof Request
      ? { method: input.method, headers: input.headers, body: input.body }
      : {}),
    ...(init || {}),
    redirect: 'manual',
  };

  for (let hop = 0; hop < 5; hop++) {
    const safeUrl = await assertSafePublicUrl(currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(safeUrl.toString(), { ...currentInit, signal: controller.signal });
      clearTimeout(timer);
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (loc) {
          currentUrl = new URL(loc, safeUrl).toString();
          if (res.status === 301 || res.status === 302 || res.status === 303) {
            currentInit = { ...currentInit, method: 'GET', body: undefined };
          }
          continue;
        }
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  }
  throw new Error('Excesso de redirecionamentos HTTP.');
}

function stripExt(p: string): string {
  return p.replace(API_FILE_RE, '');
}

export interface ApiRouteMatch {
  filePath: string;
  params: Record<string, string | string[]>;
}

function compileSegmentPattern(patternPath: string, reqPath: string): Record<string, string | string[]> | null {
  const patParts = stripExt(normPath(patternPath)).split('/').filter(Boolean);
  const reqClean = stripExt(normPath(reqPath));
  const reqParts = reqClean.split('/').filter(Boolean);
  const params: Record<string, string | string[]> = {};

  for (let i = 0; i < patParts.length; i++) {
    const seg = patParts[i] ?? '';
    const catchAll = seg.match(/^\[\[\.\.\.(.+)\]\]$/) || seg.match(/^\[\.\.\.(.+)\]$/);
    if (catchAll) {
      const optional = seg.startsWith('[[');
      const rest = reqParts.slice(i).map(decodeURIComponent);
      if (!optional && rest.length === 0) return null;
      params[catchAll[1]] = rest;
      return params;
    }
    const dyn = seg.match(/^\[(.+)\]$/);
    const val = reqParts[i];
    if (dyn) {
      if (val === undefined) return null;
      params[dyn[1]] = decodeURIComponent(val);
    } else if (seg !== val) {
      return null;
    }
  }

  return patParts.length === reqParts.length ? params : null;
}

export function matchVercelApiRoute(reqPath: string, apiRoutes: string[], apiDir = '/api'): ApiRouteMatch | null {
  const normReq = normPath(reqPath);
  const normDir = normPath(apiDir);
  const reqCandidates = [normReq];
  if (normDir !== '/api' && normReq.startsWith('/api/')) {
    reqCandidates.push(normPath(normDir + normReq.slice(4)));
  } else if (normDir !== '/api' && normReq === '/api') {
    reqCandidates.push(normDir);
  }

  // Pass 1: exact file match (with or without extension)
  for (const cand of reqCandidates) {
    const exactFile = apiRoutes.find((r) => r === cand);
    if (exactFile) return { filePath: exactFile, params: {} };

    const strippedCand = stripExt(cand);
    const noExtMatch = apiRoutes.find((r) => stripExt(r) === strippedCand);
    if (noExtMatch) return { filePath: noExtMatch, params: {} };

    const indexMatch = apiRoutes.find((r) => stripExt(r) === normPath(strippedCand + '/index'));
    if (indexMatch) return { filePath: indexMatch, params: {} };
  }

  // Pass 2: dynamic [param] & [...catchall] Vercel segments
  for (const cand of reqCandidates) {
    for (const route of apiRoutes) {
      if (!route.includes('[')) continue;
      const params = compileSegmentPattern(route, cand);
      if (params) return { filePath: route, params };
    }
  }

  return null;
}

export function bundleCanHandleApiPath(
  files: Map<string, HostedFileEntry>,
  det: ProjectDetection,
  reqPath: string,
): boolean {
  if (matchVercelApiRoute(reqPath, det.apiRoutes, det.apiDir)) return true;
  if (det.apiEntry && files.has(det.apiEntry)) {
    const entry = files.get(det.apiEntry);
    const raw = entry ? decodeDataUrlOrText(entry.content).buffer.toString('utf8') : '';
    const strippedReq = stripExt(normPath(reqPath));
    if (raw.includes(normPath(reqPath)) || raw.includes(strippedReq) || det.kind === 'api') {
      return true;
    }
  }
  return false;
}

function createVirtualFs(files: Map<string, HostedFileEntry>) {
  const readEntry = (target: unknown): Buffer => {
    const resolved = normPath(String(target ?? ''));
    const entry = files.get(resolved);
    if (!entry || entry.kind !== 'f') {
      const err = new Error(`ENOENT: arquivo não encontrado no projeto: ${resolved}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return entry.encoding === 'base64'
      ? Buffer.from(entry.content, 'base64')
      : decodeDataUrlOrText(entry.content).buffer;
  };

  const existsSync = (target: unknown): boolean => {
    const resolved = normPath(String(target ?? ''));
    if (resolved === '/') return true;
    if (files.has(resolved)) return true;
    const pref = resolved + '/';
    for (const k of files.keys()) {
      if (k.startsWith(pref)) return true;
    }
    return false;
  };

  const readdirSync = (target: unknown): string[] => {
    const resolved = normPath(String(target ?? '/'));
    const pref = resolved === '/' ? '/' : resolved + '/';
    const names = new Set<string>();
    for (const k of files.keys()) {
      if (k.startsWith(pref)) {
        const rest = k.slice(pref.length);
        const first = rest.split('/')[0];
        if (first) names.add(first);
      }
    }
    return Array.from(names);
  };

  const statSync = (target: unknown) => {
    const resolved = normPath(String(target ?? ''));
    const entry = files.get(resolved);
    if (entry && entry.kind === 'f') {
      const len = Buffer.byteLength(entry.content, entry.encoding === 'base64' ? 'base64' : 'utf8');
      return { isFile: () => true, isDirectory: () => false, size: len };
    }
    if (existsSync(resolved)) {
      return { isFile: () => false, isDirectory: () => true, size: 0 };
    }
    const err = new Error(`ENOENT: caminho não encontrado: ${resolved}`) as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    throw err;
  };

  const readFileSync = (target: unknown, opts?: BufferEncoding | { encoding?: BufferEncoding | null }) => {
    const buf = readEntry(target);
    const enc = typeof opts === 'string' ? opts : opts?.encoding;
    return enc ? buf.toString(enc) : buf;
  };

  const readOnlyErr = () => {
    const err = new Error('EROFS: sistema de arquivos somente leitura no runtime serverless') as NodeJS.ErrnoException;
    err.code = 'EROFS';
    return err;
  };

  const promises = {
    readFile: async (t: unknown, o?: BufferEncoding | { encoding?: BufferEncoding | null }) => readFileSync(t, o),
    readdir: async (t: unknown) => readdirSync(t),
    stat: async (t: unknown) => statSync(t),
    lstat: async (t: unknown) => statSync(t),
    access: async (t: unknown) => {
      if (!existsSync(t)) throw readEntry(t);
    },
    writeFile: async () => { throw readOnlyErr(); },
    mkdir: async () => { throw readOnlyErr(); },
    unlink: async () => { throw readOnlyErr(); },
  };

  return {
    existsSync,
    readFileSync,
    readdirSync,
    statSync,
    lstatSync: statSync,
    writeFileSync: () => { throw readOnlyErr(); },
    mkdirSync: () => { throw readOnlyErr(); },
    unlinkSync: () => { throw readOnlyErr(); },
    promises,
  };
}

interface RouteLayer {
  method: string; // 'ALL' | 'USE' | 'GET' | 'POST' | ...
  prefix: string;
  regex: RegExp | null;
  paramNames: string[];
  handler: (...args: unknown[]) => unknown;
}

function compileExpressPath(pattern: unknown, isMiddleware: boolean): { regex: RegExp | null; paramNames: string[] } {
  if (pattern instanceof RegExp) return { regex: pattern, paramNames: [] };
  if (typeof pattern !== 'string') return { regex: null, paramNames: [] };
  const clean = pattern === '*' ? '(.*)' : normPath(pattern);
  if (clean === '/' && isMiddleware) return { regex: null, paramNames: [] };

  const paramNames: string[] = [];
  let reStr = '^';
  const parts = clean.split('/').filter(Boolean);
  for (const p of parts) {
    if (p === '*' || p === '(.*)') {
      paramNames.push('0');
      reStr += '(?:/(.*))?';
    } else if (p.startsWith(':')) {
      const optional = p.endsWith('?');
      const name = p.slice(1).replace(/\?$/, '');
      paramNames.push(name);
      reStr += optional ? '(?:/([^/]+))?' : '/([^/]+)';
    } else {
      reStr += '/' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  if (parts.length === 0) reStr += '/?';
  reStr += isMiddleware ? '(?:/|$)' : '/?$';
  return { regex: new RegExp(reStr), paramNames };
}

function createVirtualExpress(registerApp: (app: VirtualExpressApp) => void) {
  function createRouterOrApp(isApp: boolean): VirtualExpressApp {
    const layers: RouteLayer[] = [];

    const appFn = ((req: unknown, res: unknown, next?: () => void) => {
      void dispatchLayers(layers, req as Record<string, unknown>, res as Record<string, unknown>, next);
    }) as VirtualExpressApp;

    appFn.__isGitxExpressApp = true;
    appFn.__layers = layers;
    appFn.locals = {};
    appFn.settings = {};
    appFn.set = (k: string, v: unknown) => {
      appFn.settings[k] = v;
      return appFn;
    };
    appFn.get = ((pathOrKey: unknown, ...handlers: unknown[]) => {
      if (handlers.length === 0 && typeof pathOrKey === 'string') {
        return appFn.settings[pathOrKey];
      }
      return addRoutes('GET', pathOrKey, handlers);
    }) as VirtualExpressApp['get'];

    const addRoutes = (method: string, pathOrFn: unknown, handlers: unknown[]) => {
      let pathPattern = '/';
      let fns = handlers;
      if (typeof pathOrFn === 'function') {
        fns = [pathOrFn, ...handlers];
      } else if (typeof pathOrFn === 'string' || pathOrFn instanceof RegExp) {
        pathPattern = pathOrFn instanceof RegExp ? pathOrFn.source : pathOrFn;
      } else if (Array.isArray(pathOrFn)) {
        for (const item of pathOrFn) addRoutes(method, item, handlers);
        return appFn;
      }

      const isUse = method === 'USE';
      const compiled = typeof pathOrFn === 'function'
        ? { regex: null, paramNames: [] }
        : compileExpressPath(pathOrFn, isUse);

      for (const fn of fns) {
        if (typeof fn === 'function') {
          layers.push({
            method,
            prefix: typeof pathOrFn === 'string' ? normPath(pathOrFn) : '/',
            regex: compiled.regex,
            paramNames: compiled.paramNames,
            handler: fn as (...args: unknown[]) => unknown,
          });
        }
      }
      return appFn;
    };

    appFn.use = (first: unknown, ...rest: unknown[]) => addRoutes('USE', first, rest);
    for (const m of ['post', 'put', 'patch', 'delete', 'options', 'head', 'all'] as const) {
      appFn[m] = (p: unknown, ...fns: unknown[]) => addRoutes(m.toUpperCase(), p, fns);
    }
    appFn.listen = (_port?: unknown, _hostOrCb?: unknown, maybeCb?: unknown) => {
      registerApp(appFn);
      const cb = typeof _port === 'function' ? _port : typeof _hostOrCb === 'function' ? _hostOrCb : maybeCb;
      if (typeof cb === 'function') {
        try { cb(); } catch { /* noop */ }
      }
      return { close: (c?: () => void) => c?.(), address: () => ({ port: 3000 }) };
    };

    if (isApp) registerApp(appFn);
    return appFn;
  }

  const expressFactory = () => createRouterOrApp(true);
  expressFactory.Router = () => createRouterOrApp(false);
  expressFactory.json = () => (_req: unknown, _res: unknown, next: () => void) => next();
  expressFactory.urlencoded = () => (_req: unknown, _res: unknown, next: () => void) => next();
  expressFactory.text = () => (_req: unknown, _res: unknown, next: () => void) => next();
  expressFactory.raw = () => (_req: unknown, _res: unknown, next: () => void) => next();
  expressFactory.static = () => (_req: unknown, _res: unknown, next: () => void) => next();
  return expressFactory;
}

interface VirtualExpressApp {
  (req: unknown, res: unknown, next?: () => void): void;
  __isGitxExpressApp: boolean;
  __layers: RouteLayer[];
  locals: Record<string, unknown>;
  settings: Record<string, unknown>;
  set: (k: string, v: unknown) => VirtualExpressApp;
  use: (first: unknown, ...rest: unknown[]) => VirtualExpressApp;
  get: ((pathOrKey: unknown, ...handlers: unknown[]) => unknown);
  post: (p: unknown, ...fns: unknown[]) => VirtualExpressApp;
  put: (p: unknown, ...fns: unknown[]) => VirtualExpressApp;
  patch: (p: unknown, ...fns: unknown[]) => VirtualExpressApp;
  delete: (p: unknown, ...fns: unknown[]) => VirtualExpressApp;
  options: (p: unknown, ...fns: unknown[]) => VirtualExpressApp;
  head: (p: unknown, ...fns: unknown[]) => VirtualExpressApp;
  all: (p: unknown, ...fns: unknown[]) => VirtualExpressApp;
  listen: (port?: unknown, hostOrCb?: unknown, maybeCb?: unknown) => unknown;
}

async function dispatchLayers(
  layers: RouteLayer[],
  req: Record<string, unknown>,
  res: Record<string, unknown>,
  outNext?: () => void,
): Promise<boolean> {
  const reqMethod = String(req.method ?? 'GET').toUpperCase();
  const fullPath = normPath(String(req.path ?? '/'));
  let idx = 0;

  const step = async (err?: unknown): Promise<boolean> => {
    if ((res as { __ended?: boolean }).__ended) return true;
    while (idx < layers.length) {
      const layer = layers[idx++];
      if (err) {
        if (layer.handler.length >= 4) {
          try {
            await layer.handler(err, req, res, (e?: unknown) => void step(e));
            return true;
          } catch (nextErr) {
            err = nextErr;
          }
        }
        continue;
      }

      if (layer.method !== 'USE' && layer.method !== 'ALL' && layer.method !== reqMethod) {
        continue;
      }

      const prevParams = { ...(req.params as Record<string, unknown> || {}) };
      if (layer.regex) {
        const m = layer.regex.exec(fullPath);
        if (!m) continue;
        const matched: Record<string, string> = {};
        layer.paramNames.forEach((name, i) => {
          if (m[i + 1] !== undefined) matched[name] = decodeURIComponent(m[i + 1]);
        });
        req.params = { ...prevParams, ...matched };
      }

      let nextCalled = false;
      let nextErr: unknown = undefined;
      let resolvedViaNext = false;
      await new Promise<void>((resolve, reject) => {
        const nextFn = (e?: unknown) => {
          nextCalled = true;
          nextErr = e;
          resolvedViaNext = true;
          resolve();
        };
        const prevOnEnd = (res as { __onEnd?: () => void }).__onEnd;
        (res as { __onEnd?: () => void }).__onEnd = () => {
          prevOnEnd?.();
          resolve();
        };
        try {
          const ret = layer.handler(req, res, nextFn);
          if (ret && typeof (ret as Promise<unknown>).then === 'function') {
            (ret as Promise<unknown>).then(() => {
              if (!resolvedViaNext && layer.handler.length < 3) resolve();
              else if (!resolvedViaNext) {
                setImmediate(() => {
                  if (!resolvedViaNext && !(res as { __ended?: boolean }).__ended) {
                    resolve();
                  }
                });
              }
            }, reject);
          } else if (layer.handler.length < 3 || (res as { __ended?: boolean }).__ended) {
            resolve();
          }
        } catch (syncErr) {
          reject(syncErr);
        }
      });

      if ((res as { __ended?: boolean }).__ended) return true;
      if (nextCalled) {
        req.params = prevParams;
        if (nextErr) {
          err = nextErr;
        }
        continue;
      }
      req.params = prevParams;
    }

    if (err) throw err;
    outNext?.();
    return false;
  };

  return step();
}

function cleanDepVersion(raw: string | undefined): string {
  const m = (raw ?? '').match(/\d+\.\d+\.\d+|\d+\.\d+|\d+/);
  return m ? m[0] : '';
}

async function preloadExternalDependencies(
  files: Map<string, HostedFileEntry>,
  det: ProjectDetection,
): Promise<Map<string, string>> {
  const loaded = new Map<string, string>();
  const skipSet = new Set([
    'express', 'cors', 'morgan', 'helmet', 'body-parser', 'dotenv',
    'typescript', 'ts-node', 'tsx', 'nodemon', 'vite', 'eslint', 'prettier',
  ]);
  const specRe = /(?:import\s+[\s\S]*?\s+from\s+|import\s+|require\s*\(\s*)["']([^"'./][^"']*)["']/g;
  const needed = new Set<string>();

  for (const f of files.values()) {
    if (f.kind !== 'f' || !API_FILE_RE.test(f.path)) continue;
    const text = decodeDataUrlOrText(f.content).buffer.toString('utf8');
    specRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = specRe.exec(text)) !== null) {
      const spec = m[1];
      if (!spec || spec.startsWith('@/') || spec.startsWith('node:')) continue;
      if (BLOCKED_MODULES.has(spec) || skipSet.has(spec)) continue;
      if (['crypto', 'url', 'querystring', 'path', 'buffer', 'util', 'events', 'stream', 'zlib', 'fs', 'fs/promises', 'http', 'https'].includes(spec)) {
        continue;
      }
      needed.add(spec);
      if (needed.size >= 10) break;
    }
  }

  await Promise.all(
    Array.from(needed).map(async (spec) => {
      const parts = spec.startsWith('@') ? spec.split('/').slice(0, 2) : spec.split('/').slice(0, 1);
      const rootPkg = parts.join('/');
      const sub = spec.slice(rootPkg.length);
      const ver = cleanDepVersion(det.deps[rootPkg]);
      const cacheKey = `${rootPkg}@${ver}${sub}`;
      const cached = externalPkgCache.get(cacheKey);
      if (cached !== undefined) {
        loaded.set(spec, cached);
        return;
      }
      const cdnUrl = `https://esm.sh/${rootPkg}${ver ? '@' + ver : ''}${sub}?bundle=all&target=es2022`;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        const res = await fetch(cdnUrl, { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) return;
        const text = await res.text();
        if (text.length > MAX_PKG_BYTES) return;
        const cjs = transform(text, { transforms: ['imports'], disableESTransforms: true }).code;
        externalPkgCache.set(cacheKey, cjs);
        loaded.set(spec, cjs);
      } catch {
        // Ignore unavailable external package; error surfaces if actually required at runtime
      }
    }),
  );

  return loaded;
}

function buildCorsShim() {
  return (opts?: { origin?: string | string[] | boolean; methods?: string | string[] }) =>
    (req: Record<string, unknown>, res: { setHeader: (k: string, v: string) => void; status: (c: number) => { end: () => void } }, next: () => void) => {
      const origin = typeof opts?.origin === 'string' ? opts.origin : '*';
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', Array.isArray(opts?.methods) ? opts.methods.join(',') : (opts?.methods || 'GET,HEAD,PUT,PATCH,POST,DELETE'));
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (String(req.method || '').toUpperCase() === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      next();
    };
}

function buildCookieMap(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export async function executeServerlessHandler(opts: {
  files: Map<string, HostedFileEntry>;
  det: ProjectDetection;
  entryFile: string;
  req: express.Request;
  res: express.Response;
  routePath: string;
  routeParams?: Record<string, string | string[]>;
}): Promise<boolean> {
  const { files, det, entryFile, req, res, routePath, routeParams = {} } = opts;
  const externalMods = await preloadExternalDependencies(files, det);
  const vfs = createVirtualFs(files);
  let capturedExpressApp: VirtualExpressApp | null = null;
  let capturedHttpListener: ((r: unknown, s: unknown) => unknown) | null = null;

  const virtualExpress = createVirtualExpress((app) => {
    capturedExpressApp = app;
  });
  const virtualCors = buildCorsShim();

  const safeProcess = {
    env: {
      NODE_ENV: 'production',
      VERCEL: '1',
      VERCEL_ENV: 'production',
      ...det.pkgEnv,
    },
    version: process.version,
    platform: 'linux',
    arch: 'x64',
    cwd: () => '/',
    nextTick: (cb: (...args: unknown[]) => void, ...args: unknown[]) => queueMicrotask(() => cb(...args)),
  };

  const sandboxGlobals: Record<string, unknown> = {
    console,
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Headers,
    Request,
    Response,
    FormData,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    structuredClone,
    atob,
    btoa,
    crypto: crypto.webcrypto,
    fetch: sandboxFetch,
    process: safeProcess,
  };
  sandboxGlobals.globalThis = sandboxGlobals;
  sandboxGlobals.global = sandboxGlobals;

  const context = vm.createContext(sandboxGlobals);
  const moduleCache = new Map<string, { exports: unknown }>();

  const resolveLocalModule = (fromFile: string, spec: string): string | null => {
    let target = spec;
    let aliased = false;
    for (const [pref, repl] of Object.entries(det.aliases)) {
      if (spec.startsWith(pref)) {
        target = (repl.endsWith('/') ? repl : repl + '/') + spec.slice(pref.length);
        aliased = true;
        break;
      }
    }
    if (!aliased && !spec.startsWith('.') && !spec.startsWith('/')) return null;

    const baseResolved = resolveRelPath(dirOf(fromFile), target);
    const candidates = [
      baseResolved,
      baseResolved + '.ts',
      baseResolved + '.js',
      baseResolved + '.mjs',
      baseResolved + '.cjs',
      baseResolved + '.json',
      baseResolved + '/index.ts',
      baseResolved + '/index.js',
      baseResolved + '/index.mjs',
    ];
    // Handle TS ESM ".js" import referencing a ".ts" file in source
    if (baseResolved.endsWith('.js')) {
      candidates.unshift(baseResolved.replace(/\.js$/i, '.ts'));
    }
    for (const c of candidates) {
      if (files.has(normPath(c))) return normPath(c);
    }
    return null;
  };

  const runModule = (filePath: string): unknown => {
    const np = normPath(filePath);
    const cached = moduleCache.get(np);
    if (cached) return cached.exports;

    const entry = files.get(np);
    if (!entry || entry.kind !== 'f') {
      throw new Error(`Módulo não encontrado: ${np}`);
    }
    const rawCode = decodeDataUrlOrText(entry.content).buffer.toString('utf8');
    if (extOf(np) === 'json') {
      const parsed = JSON.parse(rawCode) as unknown;
      moduleCache.set(np, { exports: parsed });
      return parsed;
    }

    const modObj = { exports: {} as Record<string, unknown> };
    moduleCache.set(np, modObj);

    const isTs = extOf(np) === 'ts' || extOf(np) === 'tsx';
    let cjsCode = transform(rawCode, {
      transforms: isTs ? ['typescript', 'imports'] : ['imports'],
      disableESTransforms: true,
    }).code;
    cjsCode = cjsCode.replace(/\bimport\s*\(/g, '__gitxImport(');

    const localRequire = (spec: string): unknown => {
      if (BLOCKED_MODULES.has(spec)) {
        throw new Error(`Módulo bloqueado no runtime serverless: ${spec}`);
      }
      if (spec === 'crypto' || spec === 'node:crypto') return crypto;
      if (spec === 'url' || spec === 'node:url') return url;
      if (spec === 'querystring' || spec === 'node:querystring') return querystring;
      if (spec === 'path' || spec === 'node:path') return path.posix;
      if (spec === 'buffer' || spec === 'node:buffer') return { Buffer };
      if (spec === 'util' || spec === 'node:util') return util;
      if (spec === 'events' || spec === 'node:events') return events;
      if (spec === 'stream' || spec === 'node:stream') return stream;
      if (spec === 'zlib' || spec === 'node:zlib') return zlib;
      if (spec === 'fs' || spec === 'node:fs') return vfs;
      if (spec === 'fs/promises' || spec === 'node:fs/promises') return vfs.promises;
      if (spec === 'express') return virtualExpress;
      if (spec === 'cors') return virtualCors;
      if (spec === 'morgan' || spec === 'helmet' || spec === 'dotenv') {
        if (spec === 'dotenv') return { config: () => ({ parsed: safeProcess.env }) };
        return () => (_req: unknown, _res: unknown, next: () => void) => next();
      }
      if (spec === 'http' || spec === 'node:http' || spec === 'https' || spec === 'node:https') {
        return {
          createServer: (listener?: (r: unknown, s: unknown) => unknown) => {
            if (typeof listener === 'function') capturedHttpListener = listener;
            return {
              listen: (_p?: unknown, _h?: unknown, cb?: unknown) => {
                const fn = typeof _p === 'function' ? _p : typeof _h === 'function' ? _h : cb;
                if (typeof fn === 'function') fn();
              },
              close: (c?: () => void) => c?.(),
            };
          },
        };
      }
      if (spec === 'node-fetch' || spec === 'cross-fetch') return sandboxFetch;

      const localTarget = resolveLocalModule(np, spec);
      if (localTarget) return runModule(localTarget);

      const extCode = externalMods.get(spec);
      if (extCode !== undefined) {
        const extMod = { exports: {} as Record<string, unknown> };
        const extWrapped = `(function(exports, require, module, __filename, __dirname, __gitxImport) { ${extCode}\n })`;
        const extFn = vm.runInContext(extWrapped, context, { timeout: SANDBOX_SYNC_TIMEOUT_MS, filename: spec });
        extFn(extMod.exports, localRequire, extMod, `/${spec}`, '/', async (s: string) => localRequire(s));
        return extMod.exports;
      }

      throw new Error(`Dependência "${spec}" não encontrada. Verifique o package.json ou use módulos compatíveis.`);
    };

    const dynamicImport = async (spec: string) => localRequire(spec);

    const wrapped = `(function(exports, require, module, __filename, __dirname, __gitxImport) { ${cjsCode}\n })`;
    const compiledFn = vm.runInContext(wrapped, context, {
      timeout: SANDBOX_SYNC_TIMEOUT_MS,
      filename: np,
    }) as (
      exp: unknown,
      reqFn: (s: string) => unknown,
      m: { exports: unknown },
      fn: string,
      dn: string,
      dyn: (s: string) => Promise<unknown>,
    ) => void;

    compiledFn(modObj.exports, localRequire, modObj, np, dirOf(np), dynamicImport);
    return modObj.exports;
  };

  let exported: unknown;
  try {
    exported = runModule(entryFile);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erro ao carregar função serverless.';
    if (!res.headersSent) {
      res.status(500).json({ error: msg, file: entryFile });
    }
    return true;
  }

  // Build Vercel-compatible request & response adapters
  const queryObj: Record<string, unknown> = { ...routeParams };
  for (const [k, v] of Object.entries(req.query)) {
    queryObj[k] = v;
  }

  const vReq: Record<string, unknown> = {
    method: req.method,
    url: req.url,
    originalUrl: req.originalUrl,
    path: routePath,
    query: queryObj,
    params: { ...routeParams },
    headers: { ...req.headers },
    cookies: buildCookieMap(req.headers.cookie),
    body: req.body ?? {},
    ip: req.ip,
    protocol: req.protocol,
    get: (headerName: string) => req.get(headerName),
  };

  let ended = false;
  let finishResolve: (() => void) | null = null;
  const finishPromise = new Promise<void>((resolve) => {
    finishResolve = resolve;
  });

  const vRes: Record<string, unknown> = {
    statusCode: 200,
    headersSent: false,
    __ended: false,
    locals: {},
    status(code: number) {
      this.statusCode = code;
      res.status(code);
      return this;
    },
    setHeader(name: string, val: string | number | readonly string[]) {
      if (!res.headersSent) res.setHeader(name, val);
      return this;
    },
    getHeader(name: string) {
      return res.getHeader(name);
    },
    removeHeader(name: string) {
      res.removeHeader(name);
      return this;
    },
    header(name: string, val: string | number | readonly string[]) {
      return (this.setHeader as (n: string, v: string | number | readonly string[]) => unknown)(name, val);
    },
    set(name: string | Record<string, string>, val?: string) {
      if (typeof name === 'object') {
        for (const [k, v] of Object.entries(name)) res.setHeader(k, v);
      } else if (val !== undefined) {
        res.setHeader(name, val);
      }
      return this;
    },
    type(mimeOrExt: string) {
      res.type(mimeOrExt);
      return this;
    },
    writeHead(code: number, headers?: Record<string, string | string[]>) {
      this.statusCode = code;
      res.status(code);
      if (headers) {
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      }
      return this;
    },
    write(chunk: unknown) {
      if (!ended && !res.headersSent) {
        res.write(chunk);
      }
      return true;
    },
    json(data: unknown) {
      if (ended) return this;
      ended = true;
      this.__ended = true;
      this.headersSent = true;
      res.status(Number(this.statusCode || 200)).json(data);
      (this.__onEnd as (() => void) | undefined)?.();
      finishResolve?.();
      return this;
    },
    jsonp(data: unknown) {
      return (this.json as (d: unknown) => unknown)(data);
    },
    send(body?: unknown) {
      if (ended) return this;
      ended = true;
      this.__ended = true;
      this.headersSent = true;
      if (typeof body === 'object' && body !== null && !Buffer.isBuffer(body)) {
        res.status(Number(this.statusCode || 200)).json(body);
      } else {
        res.status(Number(this.statusCode || 200)).send(body ?? '');
      }
      (this.__onEnd as (() => void) | undefined)?.();
      finishResolve?.();
      return this;
    },
    end(body?: unknown) {
      if (ended) return this;
      ended = true;
      this.__ended = true;
      this.headersSent = true;
      if (body !== undefined) {
        res.status(Number(this.statusCode || 200)).send(body);
      } else {
        res.status(Number(this.statusCode || 200)).end();
      }
      (this.__onEnd as (() => void) | undefined)?.();
      finishResolve?.();
      return this;
    },
    redirect(statusOrUrl: number | string, maybeUrl?: string) {
      if (ended) return this;
      ended = true;
      this.__ended = true;
      this.headersSent = true;
      if (typeof statusOrUrl === 'number' && maybeUrl) res.redirect(statusOrUrl, maybeUrl);
      else res.redirect(String(statusOrUrl));
      (this.__onEnd as (() => void) | undefined)?.();
      finishResolve?.();
      return this;
    },
  };

  const expObj = exported as Record<string, unknown> | ((...args: unknown[]) => unknown) | null;
  const webMethodFn =
    expObj && typeof expObj === 'object' && typeof (expObj as Record<string, unknown>)[req.method.toUpperCase()] === 'function'
      ? ((expObj as Record<string, unknown>)[req.method.toUpperCase()] as (request: Request) => Promise<Response> | Response)
      : null;

  const execAsync = async (): Promise<boolean> => {
    // 1. Virtual Express App (exported directly or started via app.listen)
    const expressApp =
      expObj && (expObj as { __isGitxExpressApp?: boolean }).__isGitxExpressApp
        ? (expObj as VirtualExpressApp)
        : expObj &&
            typeof expObj === 'object' &&
            ((expObj as Record<string, unknown>).default as { __isGitxExpressApp?: boolean } | undefined)?.__isGitxExpressApp
          ? ((expObj as Record<string, unknown>).default as VirtualExpressApp)
          : capturedExpressApp;

    if (expressApp) {
      const handled = await dispatchLayers(expressApp.__layers, vReq, vRes);
      return handled || ended;
    }

    // 2. http.createServer listener
    if (capturedHttpListener) {
      await Promise.race([
        Promise.resolve(capturedHttpListener(vReq, vRes)).then(() => (ended ? Promise.resolve() : finishPromise)),
        finishPromise,
      ]);
      return ended;
    }

    // 3. Web Standard Fetch Handler (export async function GET(request) { return Response.json(...); })
    if (webMethodFn) {
      const proto = req.protocol || 'https';
      const host = req.get('host') || 'localhost';
      const fullUrl = `${proto}://${host}${routePath}${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(','));
      }
      const hasBody = !['GET', 'HEAD'].includes(req.method.toUpperCase());
      const bodyStr = hasBody
        ? typeof req.body === 'string'
          ? req.body
          : JSON.stringify(req.body ?? {})
        : undefined;
      const webReq = new Request(fullUrl, {
        method: req.method,
        headers,
        body: bodyStr,
      });
      const webRes = await webMethodFn(webReq);
      if (webRes instanceof Response) {
        webRes.headers.forEach((v, k) => {
          if (k.toLowerCase() !== 'transfer-encoding' && k.toLowerCase() !== 'content-encoding') {
            res.setHeader(k, v);
          }
        });
        const buf = Buffer.from(await webRes.arrayBuffer());
        res.status(webRes.status).send(buf);
        ended = true;
        return true;
      }
    }

    // 4. Standard Node/Vercel Handler (export default (req, res) => ... | module.exports = ...)
    const nodeFn =
      typeof expObj === 'function'
        ? expObj
        : expObj && typeof expObj === 'object' && typeof (expObj as Record<string, unknown>).default === 'function'
          ? ((expObj as Record<string, unknown>).default as (...args: unknown[]) => unknown)
          : expObj && typeof expObj === 'object' && typeof (expObj as Record<string, unknown>).handler === 'function'
            ? ((expObj as Record<string, unknown>).handler as (...args: unknown[]) => unknown)
            : null;

    if (!nodeFn) {
      return false;
    }

    const ret = nodeFn(vReq, vRes);
    if (ret && typeof (ret as Promise<unknown>).then === 'function') {
      const awaited = await ret;
      if (!ended && awaited !== undefined && awaited !== vRes) {
        if (awaited instanceof Response) {
          awaited.headers.forEach((v, k) => res.setHeader(k, v));
          res.status(awaited.status).send(Buffer.from(await awaited.arrayBuffer()));
          ended = true;
        } else if (typeof awaited === 'object') {
          (vRes.json as (d: unknown) => void)(awaited);
        } else {
          (vRes.send as (d: unknown) => void)(awaited);
        }
      }
    } else if (!ended) {
      await Promise.race([
        finishPromise,
        new Promise<void>((r) => setTimeout(r, 50)),
      ]);
    }
    return ended;
  };

  try {
    const handled = await Promise.race([
      execAsync(),
      new Promise<boolean>((_, reject) =>
        setTimeout(() => reject(new Error('Tempo limite da função API excedido (10s).')), SANDBOX_ASYNC_TIMEOUT_MS),
      ),
    ]);
    return handled;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Erro interno ao executar função API.';
    if (!res.headersSent) {
      res.status(msg.includes('Tempo limite') ? 504 : 500).json({ error: msg, route: routePath });
    }
    return true;
  }
}
