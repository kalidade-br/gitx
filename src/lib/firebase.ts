import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  serverTimestamp,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
export const cloudProjectId = firebaseConfig.projectId;

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Firestore offline — verifique a configuração do Firebase.');
      return false;
    }
    return true;
  }
}

export async function loginWithGoogle(): Promise<User> {
  const res = await signInWithPopup(auth, googleProvider);
  return res.user;
}

export async function logoutGoogle(): Promise<void> {
  await signOut(auth);
}

// Data interfaces
export interface CloudProject {
  id: string;
  ownerId: string;
  ownerUsername: string;
  name: string;
  slug?: string;
  description?: string;
  isPublic: boolean;
  sourceRepo?: string;
  fileCount?: number;
  createdAt?: Timestamp | string;
  updatedAt?: Timestamp | string;
}

export interface CloudFileNode {
  id: string;
  projectId: string;
  ownerId: string;
  path: string;
  kind: 'f' | 'd';
  content: string;
  size: number;
  updatedAt?: Timestamp | string;
}

export interface StaticSiteRecord {
  slug: string;
  ownerId: string;
  repo: string;
  branch: string;
  sourcePath?: string;
  lastCommitSha?: string;
  fileCount?: number;
  byteCount?: number;
  isPublic: boolean;
  autoDeploy: boolean;
  createdAt?: Timestamp | string;
  updatedAt?: Timestamp | string;
}

export interface DeploymentLogRecord {
  id: string;
  slug: string;
  ownerId: string;
  status: 'running' | 'success' | 'failure';
  sha?: string;
  fileCount?: number;
  byteCount?: number;
  durationMs?: number;
  message: string;
  createdAt?: Timestamp | string;
}

export function sanitizeUsername(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 40);
  return clean.length >= 2 ? clean : 'usuario';
}

export function makeSafeId(seed?: string): string {
  if (seed) {
    return seed.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || crypto.randomUUID().replace(/-/g, '_');
  }
  return crypto.randomUUID().replace(/-/g, '_');
}

export function pathToFileId(filePath: string): string {
  // Deterministic safe doc ID from path
  let hash = 0;
  for (let i = 0; i < filePath.length; i++) {
    hash = ((hash << 5) - hash + filePath.charCodeAt(i)) | 0;
  }
  const slug = filePath.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
  return `${slug || 'node'}_${Math.abs(hash).toString(36)}`;
}

// User Profile
export async function ensureUserProfile(user: User): Promise<string> {
  const path = `users/${user.uid}`;
  try {
    const ref = doc(db, 'users', user.uid);
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const data = snap.data() as { username?: string };
      return data.username || sanitizeUsername(user.email?.split('@')[0] || 'usuario');
    }
    const username = sanitizeUsername(user.email?.split('@')[0] || user.displayName || 'usuario');
    await setDoc(ref, {
      uid: user.uid,
      username,
      displayName: (user.displayName || username).slice(0, 80),
      email: (user.email || '').slice(0, 254),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return username;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

// Saved GitHub Key (owner-only)
export async function loadSavedGithubKey(uid: string): Promise<{ token: string; login: string } | null> {
  const path = `githubKeys/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'githubKeys', uid));
    if (!snap.exists()) return null;
    const data = snap.data() as { token?: string; login?: string };
    return data.token ? { token: data.token, login: data.login || '' } : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function saveCloudGithubKey(uid: string, token: string, login: string): Promise<void> {
  const path = `githubKeys/${uid}`;
  try {
    const ref = doc(db, 'githubKeys', uid);
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, {
        token: token.slice(0, 300),
        login: login.slice(0, 100),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        uid,
        token: token.slice(0, 300),
        login: login.slice(0, 100),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteCloudGithubKey(uid: string): Promise<void> {
  const path = `githubKeys/${uid}`;
  try {
    await deleteDoc(doc(db, 'githubKeys', uid));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export interface SavedGithubRepo {
  id: string;
  uid: string;
  fullName: string;
  name: string;
  defaultBranch: string;
  description?: string;
  language?: string;
  isPrivate: boolean;
  updatedAt?: Timestamp | string;
}

export async function listSavedGithubRepos(uid: string): Promise<SavedGithubRepo[]> {
  const path = `users/${uid}/savedRepos`;
  try {
    const q = query(collection(db, 'users', uid, 'savedRepos'), orderBy('updatedAt', 'desc'), limit(100));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as SavedGithubRepo);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveCloudGithubRepo(
  uid: string,
  repo: {
    fullName: string;
    name: string;
    defaultBranch: string;
    description?: string | null;
    language?: string | null;
    isPrivate: boolean;
  },
): Promise<SavedGithubRepo> {
  const repoId = makeSafeId(repo.fullName.toLowerCase());
  const path = `users/${uid}/savedRepos/${repoId}`;
  try {
    const ref = doc(db, 'users', uid, 'savedRepos', repoId);
    const snap = await getDoc(ref);
    const desc = (repo.description || '').trim().slice(0, 300);
    const lang = (repo.language || '').trim().slice(0, 60);
    if (snap.exists()) {
      await updateDoc(ref, {
        fullName: repo.fullName.slice(0, 160),
        name: repo.name.slice(0, 100),
        defaultBranch: (repo.defaultBranch || 'main').slice(0, 100),
        ...(desc ? { description: desc } : {}),
        ...(lang ? { language: lang } : {}),
        isPrivate: Boolean(repo.isPrivate),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        id: repoId,
        uid,
        fullName: repo.fullName.slice(0, 160),
        name: repo.name.slice(0, 100),
        defaultBranch: (repo.defaultBranch || 'main').slice(0, 100),
        ...(desc ? { description: desc } : {}),
        ...(lang ? { language: lang } : {}),
        isPrivate: Boolean(repo.isPrivate),
        updatedAt: serverTimestamp(),
      });
    }
    return {
      id: repoId,
      uid,
      fullName: repo.fullName.slice(0, 160),
      name: repo.name.slice(0, 100),
      defaultBranch: (repo.defaultBranch || 'main').slice(0, 100),
      ...(desc ? { description: desc } : {}),
      ...(lang ? { language: lang } : {}),
      isPrivate: Boolean(repo.isPrivate),
      updatedAt: new Date().toISOString(),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function deleteCloudGithubRepo(uid: string, repoId: string): Promise<void> {
  const path = `users/${uid}/savedRepos/${repoId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'savedRepos', repoId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// Cloud Projects
export async function listUserProjects(uid: string): Promise<CloudProject[]> {
  const path = 'projects';
  try {
    const q = query(
      collection(db, 'projects'),
      where('ownerId', '==', uid),
      orderBy('updatedAt', 'desc'),
      limit(100),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as CloudProject);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function listPublicProjects(): Promise<CloudProject[]> {
  const path = 'projects';
  try {
    const q = query(
      collection(db, 'projects'),
      where('isPublic', '==', true),
      limit(50),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as CloudProject);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function createCloudProject(params: {
  ownerId: string;
  ownerUsername: string;
  name: string;
  slug?: string;
  description?: string;
  isPublic?: boolean;
  sourceRepo?: string;
}): Promise<CloudProject> {
  const id = makeSafeId();
  const path = `projects/${id}`;
  try {
    const payload = {
      id,
      ownerId: params.ownerId,
      ownerUsername: params.ownerUsername.slice(0, 40),
      name: params.name.trim().slice(0, 100),
      ...(params.slug ? { slug: params.slug.slice(0, 80) } : {}),
      ...(params.description ? { description: params.description.slice(0, 300) } : {}),
      isPublic: Boolean(params.isPublic),
      ...(params.sourceRepo ? { sourceRepo: params.sourceRepo.slice(0, 160) } : {}),
      fileCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(doc(db, 'projects', id), payload);
    return {
      ...payload,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function updateCloudProject(
  projectId: string,
  patch: Partial<Pick<CloudProject, 'name' | 'slug' | 'description' | 'isPublic' | 'fileCount'>>,
): Promise<void> {
  const path = `projects/${projectId}`;
  try {
    await updateDoc(doc(db, 'projects', projectId), {
      ...patch,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).length;
}

function truncateUtf8(str: string, maxBytes: number): { text: string; size: number } {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(str);
  if (bytes.length <= maxBytes) {
    return { text: str, size: bytes.length };
  }
  const sliced = bytes.slice(0, maxBytes);
  const text = new TextDecoder('utf-8', { fatal: false }).decode(sliced);
  return { text, size: encoder.encode(text).length };
}

export async function deleteCloudProject(projectId: string): Promise<void> {
  const path = `projects/${projectId}`;
  try {
    const projectRef = doc(db, 'projects', projectId);
    const projectSnap = await getDoc(projectRef);
    if (!projectSnap.exists()) return;

    // Delete files subcollection in small batches (<= 10 ops) so rules get() limits are never exceeded
    while (true) {
      const filesSnap = await getDocs(query(collection(db, 'projects', projectId, 'files'), limit(10)));
      if (filesSnap.empty) break;
      const batch = writeBatch(db);
      filesSnap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      if (filesSnap.size < 10) break;
    }

    await deleteDoc(projectRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

// Project Files
export async function listCloudProjectFiles(projectId: string): Promise<CloudFileNode[]> {
  const path = `projects/${projectId}/files`;
  try {
    const q = query(collection(db, 'projects', projectId, 'files'), limit(500));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as CloudFileNode);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function upsertCloudFiles(
  projectId: string,
  ownerId: string,
  items: Array<{ path: string; kind: 'f' | 'd'; content: string }>,
): Promise<CloudFileNode[]> {
  const basePath = `projects/${projectId}/files`;
  const MAX_DOC_BYTES = 940000;
  const MAX_BATCH_OPS = 8;
  const MAX_BATCH_BYTES = 2000000;

  try {
    const saved: CloudFileNode[] = [];
    let batch = writeBatch(db);
    let batchOps = 0;
    let batchBytes = 0;

    const flushBatch = async () => {
      if (batchOps === 0) return;
      await batch.commit();
      batch = writeBatch(db);
      batchOps = 0;
      batchBytes = 0;
    };

    for (const item of items) {
      const fileId = pathToFileId(item.path);
      const { text: content, size } = truncateUtf8(item.content, MAX_DOC_BYTES);
      const cleanPath = item.path.slice(0, 500);
      const estDocBytes = size + utf8ByteLength(cleanPath) + 256;

      if (batchOps >= MAX_BATCH_OPS || (batchOps > 0 && batchBytes + estDocBytes > MAX_BATCH_BYTES)) {
        await flushBatch();
      }

      const ref = doc(db, 'projects', projectId, 'files', fileId);
      batch.set(ref, {
        id: fileId,
        projectId,
        ownerId,
        path: cleanPath,
        kind: item.kind,
        content,
        size,
        updatedAt: serverTimestamp(),
      });
      batchOps += 1;
      batchBytes += estDocBytes;

      saved.push({
        id: fileId,
        projectId,
        ownerId,
        path: cleanPath,
        kind: item.kind,
        content,
        size,
        updatedAt: new Date().toISOString(),
      });
    }

    await flushBatch();
    await updateDoc(doc(db, 'projects', projectId), {
      updatedAt: serverTimestamp(),
    });
    return saved;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, basePath);
  }
}

export async function deleteCloudFiles(projectId: string, fileIds: string[]): Promise<void> {
  const basePath = `projects/${projectId}/files`;
  try {
    for (let i = 0; i < fileIds.length; i += 8) {
      const batch = writeBatch(db);
      for (const id of fileIds.slice(i, i + 8)) {
        batch.delete(doc(db, 'projects', projectId, 'files', id));
      }
      await batch.commit();
    }
    await updateDoc(doc(db, 'projects', projectId), { updatedAt: serverTimestamp() });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, basePath);
  }
}

// Git X Pages Static Sites
export async function listUserSites(uid: string): Promise<StaticSiteRecord[]> {
  const path = 'sites';
  try {
    const q = query(collection(db, 'sites'), where('ownerId', '==', uid), limit(50));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as StaticSiteRecord);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveStaticSiteRecord(site: {
  slug: string;
  ownerId: string;
  repo: string;
  branch: string;
  sourcePath: string;
  lastCommitSha: string;
  fileCount: number;
  byteCount: number;
  autoDeploy: boolean;
}): Promise<void> {
  const path = `sites/${site.slug}`;
  try {
    const ref = doc(db, 'sites', site.slug);
    const existingSnap = await getDocs(
      query(
        collection(db, 'sites'),
        where('slug', '==', site.slug),
        where('ownerId', '==', site.ownerId),
        limit(1),
      ),
    );
    if (!existingSnap.empty) {
      await updateDoc(ref, {
        branch: site.branch,
        sourcePath: site.sourcePath,
        lastCommitSha: site.lastCommitSha,
        fileCount: site.fileCount,
        byteCount: site.byteCount,
        autoDeploy: site.autoDeploy,
        isPublic: true,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        slug: site.slug,
        ownerId: site.ownerId,
        repo: site.repo,
        branch: site.branch,
        sourcePath: site.sourcePath,
        lastCommitSha: site.lastCommitSha,
        fileCount: site.fileCount,
        byteCount: site.byteCount,
        isPublic: true,
        autoDeploy: site.autoDeploy,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function recordDeploymentLog(params: {
  slug: string;
  ownerId: string;
  status: 'success' | 'failure';
  sha: string;
  fileCount: number;
  byteCount: number;
  durationMs: number;
  message: string;
}): Promise<void> {
  const id = makeSafeId();
  const path = `sites/${params.slug}/deployments/${id}`;
  try {
    await setDoc(doc(db, 'sites', params.slug, 'deployments', id), {
      id,
      slug: params.slug,
      ownerId: params.ownerId,
      status: params.status,
      sha: params.sha.slice(0, 64),
      fileCount: params.fileCount,
      byteCount: params.byteCount,
      durationMs: Math.max(0, Math.round(params.durationMs)),
      message: params.message.slice(0, 500),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function listSiteDeployments(slug: string): Promise<DeploymentLogRecord[]> {
  const path = `sites/${slug}/deployments`;
  try {
    const q = query(
      collection(db, 'sites', slug, 'deployments'),
      orderBy('createdAt', 'desc'),
      limit(20),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data() as DeploymentLogRecord);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function deleteStaticSiteRecord(slug: string): Promise<void> {
  const path = `sites/${slug}`;
  try {
    const siteRef = doc(db, 'sites', slug);
    const siteSnap = await getDoc(siteRef);
    if (!siteSnap.exists()) return;

    while (true) {
      const depSnap = await getDocs(query(collection(db, 'sites', slug, 'deployments'), limit(8)));
      if (depSnap.empty) break;
      const batch = writeBatch(db);
      depSnap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      if (depSnap.size < 8) break;
    }

    await deleteDoc(siteRef);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}
