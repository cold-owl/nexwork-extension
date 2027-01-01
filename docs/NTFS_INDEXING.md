# Optional Windows NTFS index service

**Status: proposal only; not shipped product functionality.** The current Nexwork extension intentionally exposes no Files view, file-search action, or file-management workflow. Earlier `FileTreeSource` and `VsCodeFileTreeSource` prototype code remains unused internally, but it is not wired into extension activation or the package manifest. No NTFS service, background index, named pipe, or privileged helper is shipped.

## Goal and boundary

Offer an opt-in, Windows-only metadata index for users who need fast filename search and folder enumeration across large local NTFS volumes. It must be an optional capability, not a requirement for workspace scanning or normal extension operation.

Keep the VS Code extension host unprivileged. A separately installed helper/service may perform volume-level indexing when the user explicitly installs and enables it. The extension must never elevate itself, launch `sudo`/UAC, or silently install a Windows service. Users must be able to disable the helper, remove selected volumes, clear its local database, and uninstall it independently of the extension.

The MVP indexes metadata only. It must not read file contents, index source text, inspect environment-variable values, execute files, or invoke project commands.

## Indexing model

For selected local NTFS volumes:

1. Perform an initial metadata enumeration using `FSCTL_ENUM_USN_DATA`, which enumerates USN data to obtain MFT records. Process records in bounded batches and persist a resumable checkpoint rather than building a giant in-memory file list. See [Microsoft: FSCTL_ENUM_USN_DATA](https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ni-winioctl-fsctl_enum_usn_data).
2. Store a per-volume change-journal identifier and the last processed USN. Use `FSCTL_READ_USN_JOURNAL` to retrieve subsequent change records and update the index incrementally. See [Microsoft: FSCTL_READ_USN_JOURNAL](https://learn.microsoft.com/en-us/windows/win32/api/winioctl/ni-winioctl-fsctl_read_usn_journal).
3. Treat a changed journal identifier, a journal gap/rollover, an invalid parent reference, or an unsupported record version as an index consistency failure. Mark that volume stale and schedule a bounded rescan; never silently claim the index is current. Microsoft documents that the journal identifier can change when prior USN records are no longer valid: [Using the Change Journal Identifier](https://learn.microsoft.com/en-us/windows/win32/fileio/using-the-change-journal-identifier).
4. Keep volume identity with every record. Drive letters are display hints and can change; they are not stable volume identities.

The stored metadata should be limited to what search and directory browsing require: volume identity, file reference number, parent file reference number, name, extension, directory/file attributes, size, timestamps and the last applied USN. Reconstruct paths from parent relationships and validate them against the selected volume before returning a result. SQLite is a reasonable first local store, with indexes for parent-directory lookup, normalized name, extension and volume. Full-text indexing of file contents is out of scope.

## Service and IPC boundary

The helper should expose a small, versioned, request/response protocol over a local Windows named pipe. Do not use an unauthenticated localhost TCP listener.

Use a custom pipe security descriptor restricted to the intended interactive user/session. Do not rely on the default named-pipe ACL: Microsoft documents that the default descriptor grants read access to Everyone and anonymous users. See [Named Pipe Security and Access Rights](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights).

Suggested protocol operations:

| Operation | Purpose |
|---|---|
| `hello` / `capabilities` | Negotiate protocol version and supported volumes/features |
| `listDirectory` | Return an immediate directory's children using offset/cursor pagination |
| `searchFiles` | Search names/extensions under selected roots with a result limit and continuation cursor |
| `cancel` | Cancel a long-running enumeration or search |
| `getIndexStatus` | Return per-volume readiness, last checkpoint, freshness and warnings |
| `clearVolume` | Remove one selected volume's local metadata index |

Every request needs a request ID, bounded input size, timeout and cancellation path. Every response needs a protocol version and bounded page size. Invalid paths, stale volume identities and unknown operations must fail closed. The helper must not accept shell commands, executable names, arbitrary SQL, or file-content requests from the extension.

If the helper uses a privileged service identity, it must enforce the connected user's effective file access before returning indexed paths or names. An elevated index must not become a way to browse files the user could not otherwise access. Do not follow symbolic links, junctions or other reparse points during recursive operations unless a later feature explicitly defines and tests the traversal policy.

## VS Code adapter integration

The historical prototype had a shared `FileTreeSource` seam used by its lazy Files tree and filename search. The default `VsCodeFileTreeSource` delegates to `workspace.fs.readDirectory()` and `workspace.findFiles()`.

**Historical prototype limitation:** the VS Code `workspace.fs.readDirectory()` API returns a complete immediate-directory listing. Nexwork's 500-item UI pagination limits rendered tree items, not the size of that initial filesystem response. The provider deduplicates concurrent reads, fences off stale reads after refresh, and bounds retained directory-cache entries, but it cannot guarantee a hard memory or I/O bound for one exceptionally large directory through this API. Directories above the cache budget are not retained, so requesting another page may require another full enumeration. Do not describe that prototype as streaming or fully bounded directory enumeration.

The next source-contract revision should expose cancellable `readDirectoryPage(uri, cursor, limit)` semantics. The NTFS adapter can serve true indexed pages directly. For ordinary local filesystems, evaluate a streaming directory-handle implementation; for virtual/remote VS Code filesystems, retain the VS Code API fallback and communicate its weaker bound. Preserve stable ordering only where the source can provide it without materializing an unbounded listing. The UI should not know whether results came from VS Code, an NTFS index, or a fallback source.

Selection rules:

- Use the NTFS source only when the user explicitly enables it and the selected workspace roots are covered by a ready, fresh index.
- Fall back to the VS Code source for non-NTFS volumes, remote/virtual workspaces, inaccessible roots, unsupported protocol versions, disabled service, or stale index state.
- Do not merge stale index entries with live filesystem results without marking their provenance and freshness.
- Keep the current 500-entry UI page size, bounded directory metadata cache and explicit refresh behavior.
- Keep the existing 300-result workspace search bound unless the user deliberately changes it.

## Installation, privacy and failure behavior

Installation must be a separate, explicit action with a clear explanation of why a helper is needed, what volumes will be indexed, what metadata is stored, and what privilege boundary is involved. Do not auto-start on boot by default. A user should be able to start it on demand, see indexing progress, pause it, remove a volume, clear metadata and uninstall it.

The helper must have no network requirement. It must not upload filenames, paths, hashes, or other metadata. Keep its database under a clearly disclosed local application-data location and apply restrictive filesystem ACLs. Log operational status and errors without dumping full file paths by default.

If indexing fails, the extension continues with VS Code's workspace filesystem/search APIs. Index failure must never block the dashboard, dependency analysis, project scanning or setup planner.

## Delivery phases

1. **Contract and threat model:** finalize source interfaces, protocol versioning, user/volume ACL behavior, and failure semantics.
2. **Unprivileged prototype:** a Windows-only helper for one user-selected NTFS volume, local IPC, metadata-only enumeration, and bounded search/list pages.
3. **Incremental consistency:** USN checkpointing, journal rollover detection, rename/delete handling, index health state and bounded rescan.
4. **Production packaging:** signed helper, explicit install/enable/disable/uninstall flows, per-user pipe ACLs, clear-index action and diagnostics.
5. **Validation:** synthetic MFT/USN fixtures, NTFS integration tests on disposable volumes, ACL tests, large-directory load tests, service restart/recovery tests, plus fallback tests on non-NTFS and remote workspaces.

Do not implement the privileged helper until the IPC security model, effective-user access filtering, update/rollback story and uninstall behavior have dedicated tests.
