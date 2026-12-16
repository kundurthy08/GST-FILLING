# Security Specification — Persistent GST Workspace Cloud Vault

## 1. Data Invariants
1. A `userWorkspaces/{userId}` document can only be created, read, updated, or deleted by the authenticated, email-verified user whose `request.auth.uid == userId` (or a verified admin).
2. No unauthenticated or unverified-email user (`email_verified != true`) may read or write any document.
3. A `vaultChunks/{chunkId}` document cannot exist without a valid parent `userWorkspaces/{userId}` document owned by `request.auth.uid` (verified via `existsAfter`/`getAfter` to support atomic batch creation and Master Gate enforcement).
4. Immutable ownership & audit fields (`ownerId`, `workspaceId`, `createdAt`) cannot be altered after creation.
5. `createdAt` on create and `updatedAt` on create/update must equal server `request.time`.
6. Every document write enforces strict key allowlists (`hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update) and explicit length/type/regex bounds.
7. Archived workspaces (`status == 'archived'`) are terminally locked against non-admin updates.
8. Admins collection (`/admins/{adminId}`) is strictly read-only to prevent client-side privilege escalation.

## 2. "Dirty Dozen" Adversarial Payloads (Must All Yield PERMISSION_DENIED)
1. **Unauthenticated read/write**: Request with `auth == null` on `/userWorkspaces/u1` -> `PERMISSION_DENIED`.
2. **Unverified email spoof**: Request with `email_verified == false` and matching admin email -> `PERMISSION_DENIED`.
3. **Cross-user read/list**: User `u2` reading `/userWorkspaces/u1` or listing `/userWorkspaces` without `ownerId == 'u2'` -> `PERMISSION_DENIED`.
4. **Identity spoofing on create**: User `u1` creating `/userWorkspaces/u1` with `ownerId: 'u2'` -> `PERMISSION_DENIED`.
5. **Shadow field injection**: Payload containing all valid fields plus `isAdmin: true` or `shadow: 1` -> `PERMISSION_DENIED`.
6. **ID poisoning**: Document ID exceeding 128 chars or containing invalid symbols (`/userWorkspaces/bad$id..`) -> `PERMISSION_DENIED`.
7. **Timestamp forgery**: Payload supplying client `createdAt` or `updatedAt` != `request.time` -> `PERMISSION_DENIED`.
8. **Immutable field mutation**: Update attempting to modify `ownerId` or `createdAt` -> `PERMISSION_DENIED`.
9. **Terminal state bypass**: Non-admin attempting to update an `archived` workspace -> `PERMISSION_DENIED`.
10. **Orphan chunk creation**: Creating `/userWorkspaces/u1/vaultChunks/chunk_0` when `/userWorkspaces/u1` does not exist -> `PERMISSION_DENIED`.
11. **Oversized chunk / Denial of Wallet**: Creating a chunk with `data.size() > 700000` or `totalChunks > 50` -> `PERMISSION_DENIED`.
12. **Self-assigned admin escalation**: User writing to `/admins/{uid}` -> `PERMISSION_DENIED`.
