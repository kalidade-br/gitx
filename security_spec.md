# Security Specification (Firestore Rules)

## Data Invariants
1. `users/{userId}` and `githubKeys/{userId}` are strictly isolated to `request.auth.uid == userId` with verified email (`email_verified == true`). `list` is forbidden on both PII/secret collections.
2. `projects/{projectId}` can only be created, modified, or deleted by the authenticated owner (`ownerId == request.auth.uid`), with immutable `ownerId` and `createdAt` and server-time `request.time` timestamps. Public projects (`isPublic == true`) can be read and listed safely.
3. `projects/{projectId}/files/{fileId}` enforces the Master Gate against `/projects/{projectId}`: writes require the parent project's `ownerId == request.auth.uid` and `incoming().projectId == projectId`; reads require either owner or parent `isPublic == true`.
4. `sites/{slug}` and subcollections (`files`, `deployments`) enforce the Master Gate against `/sites/{slug}`: writes require `ownerId == request.auth.uid`, reads allow public access when `isPublic == true` or owner access.
5. `test/connection` allows single-document `get` for startup connectivity checks and denies all writes.

## Adversarial Payloads ("Dirty Dozen") Blocked
1. Unauthenticated read/write to `githubKeys/{uid}` -> `PERMISSION_DENIED`
2. Cross-user read/write to `githubKeys/{otherUid}` -> `PERMISSION_DENIED`
3. Unverified email write to `projects/{id}` -> `PERMISSION_DENIED`
4. Shadow field injection (`isAdmin: true`) on `users/{uid}` or `projects/{id}` -> `PERMISSION_DENIED`
5. Owner spoofing (`ownerId: 'other-uid'`) on `projects/{id}` create -> `PERMISSION_DENIED`
6. Mutating `ownerId` or `createdAt` on `projects/{id}` update -> `PERMISSION_DENIED`
7. Client-forged timestamp (`updatedAt: pastDate`) instead of `request.time` -> `PERMISSION_DENIED`
8. Invalid path variable ID (`../../etc` or 1.5KB junk ID) -> `PERMISSION_DENIED`
9. Oversized `content` (> 900KB) in `ProjectFile` -> `PERMISSION_DENIED`
10. Orphaned `ProjectFile` referencing non-existent `projectId` -> `PERMISSION_DENIED`
11. Mutating terminal `DeploymentLog` (`status == 'success'` or `'failure'`) -> `PERMISSION_DENIED`
12. Blanket `list` scraping of private projects or `users` -> `PERMISSION_DENIED`
