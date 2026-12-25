# F3 interrupted upload recovery

This change adds an explicit **Wznów sprawdzanie** action to the lesson editor. It uses the existing authorized `upload-finalize` endpoint; recovery does not publish a version. No backend endpoint, SQL routine, bucket policy, or publication rule changes are needed.

## Failure and correction

`upload-init` creates an upload ID before Storage receives the file. Previously `stageUpload` returned that ID only after PUT completed, bundled with the browser `File`; the editor retained it only in React state. Finalization checked the returned digest and size against that in-memory object. Reload, browser termination, or session loss therefore lost the recovery path even though the server could finalize the same ID under a fresh session for its original owner. If the server had already finalized, the version appeared in history after login, but the client could not reconcile its interrupted operation and could unnecessarily upload again.

The API now records a small allowlisted metadata object before PUT: upload ID, Auth user ID, lesson ID, backend origin, expected SHA-256, byte length, and save timestamp. Local Storage holds no HTML, `File`, filename, credentials, token, or signed URL. Fresh authentication gets the user ID from the Auth response; server authorization remains mandatory. Recovery needs the same backend, owner, lesson, Admin browser origin, and browser profile.

The editor can resume without a `File`, or discard only the local recovery record. Version responses must pass the existing runtime parser and match the recorded ID, SHA-256 and size. Terminal 400/404/409/413/422 responses clear the operation and explain that the owner must select the file again. Authentication failures, throttling, uncertain outcomes, and integrity-mismatched responses retain it for an explicit retry. A missing/incomplete Storage upload cannot be reported as a successful recovery.

Completed records are removed. Each upload has a separate namespaced key, including owner, lesson and backend, so completion cannot remove another tab's operation. The editor offers pending operations one at a time. Metadata is pruned when accessed: records older than seven days, future-dated/malformed/mis-keyed records, and entries beyond the 20 most recent are removed. Retention pruning and **Usuń zapis wznowienia** never delete server objects or versions. Local Storage must be writable before any bytes are sent to Storage.

The returned version is merged by immutable ID and sorted by version number descending. Recovering an older already-finalized upload therefore preserves the latest version display and the existing confirmation before publishing an older version.

## Local regression coverage

Use the dedicated disposable stack described in [setup](setup.md#local-supabase-verification), with the local Functions CORS overlay and server-only test environment. The browser test builds Admin against the exact loopback backend and starts its own loopback preview; leave port 4174 free.

```sh
pnpm test:unit
pnpm test:admin-upload-recovery
node --test supabase/tests/backend.test.mjs
MOJA_S3_BROWSER=chromium node --test supabase/tests/browser.test.mjs
pnpm typecheck
pnpm lint
```

The focused suite exercises an actual private Storage PUT, interruption before finalization, successful server finalization with a lost response, browser process restart, fresh login, and session invalidation while immutable registration is blocked after reservation/write. It verifies no additional PUT, exact downloaded bytes, one immutable version per ID, cleared completed records, and no publication. Additional cases cover reload, missing/expired reservations, missing stages, invalid HTML, incomplete PUTs, different lessons/owners, unauthorized finalization, mismatched response size/digest, repeated attempts, and recovery after a newer version exists. Unit tests cover namespace binding, metadata allowlisting, retention, record bounds, and independent operation deletion. The existing backend suite covers concurrent idempotent finalization, independent byte/HTML validation, authorization, expiry races, and safe staging cleanup.

## Cleanup boundaries and operational follow-up

Database `uploaded` means the backend has validated and reserved the operation, not merely that the browser's PUT finished. A successful PUT with no reservation remains `issued`.

| State/object | Current behavior | Safe interpretation |
| --- | --- | --- |
| `issued`, unexpired | Original owner may finalize if all staged bytes verify | Recoverable pending upload; retain its stage while the grant is live |
| `issued`, expired, or `failed` | Finalization is denied; existing local cleanup removes eligible staging objects after both grant/application deadlines plus five minutes | Invalid/expired operation; request a new file upload |
| `uploaded`, no version | Retry revalidates the stage and can verify an already-written permanent object, then register the immutable version even after the initial expiry | Recoverable reservation; expiry alone is not proof of abandonment |
| `finalized` | Retry returns the same immutable version; eligible temporary stages can be removed | Completed operation; permanent version must be retained |
| Object with no pending-upload or version reference | Existing cleanup does not inventory it | Potential genuine orphan requiring reconciliation, not automatic deletion |

`cleanup-local-stages.mjs` deliberately excludes `uploaded` reservations and only targets `lesson-staging`. It never selects `lesson-bundles` or deletes lesson versions. Consequently an abandoned reservation, its stage, or a permanent write awaiting registration can remain indefinitely; genuine untracked objects are also outside that script. Browser metadata's seven-day/20-record bound does not expire those server reservations. If a stage disappears while only an unregistered permanent object remains, the existing finalizer cannot recover solely from that permanent object; this task does not change that backend rule.

The minimum separate operational follow-up is an authorized, initially read-only inventory joining Storage object paths to pending uploads and immutable versions. Report exact owner/lesson/upload IDs, state, deadlines, reservation time, expected integrity, and references without contents or credentials. Distinguish reservations that can still finish from genuinely untracked objects. Any future destructive cleanup needs a coordinated cancellation/locking rule that prevents concurrent finalization before deleting a candidate, and must preserve every registered immutable version, published or unpublished. A timed bulk deletion of `uploaded` rows or permanent objects is unsafe. No such deletion or hosted operation is introduced here.

G3 remains BLOCKED, G4 remains PENDING, and iOS/iPadOS remains DEFERRED.
