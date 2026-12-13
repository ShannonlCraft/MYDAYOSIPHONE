# My Day sync preview — release is gated

This is a review build, not an enabled production deployment. `sync/config.js`
has `enabled:false`. The live GitHub Pages app and main branch must remain
unchanged until the gates below are satisfied.

## What is implemented

- Per-record IDs, millisecond timestamps and logical clocks; deterministic ties.
  Tasks and vision items/steps retain their IDs. Settings, dated wins, notes and
  individual study/playbook checks have stable path IDs. Legacy habits receive
  stable identities; check state follows the habit rather than its screen slot.
- An item missing from a device never deletes a shared record. Only the app's
  explicit delete actions create tombstones. Tombstones are not garbage-collected.
- Every runtime's first successful sync is download-only, including a populated
  device. Fresh-profile startup defaults are excluded from the outgoing journal.
  Tap Sync again after initial download to publish pending local data. Subsequent
  opens, foregrounding, reconnection and debounced local changes also sync.
- Every upload follows a pull; SQL checks both the current version and a server
  receipt bound to the device. Stale requests return current records for merge.
- SQL serializes writes with a row lock and commits records, version and snapshots
  in one transaction. Retains the latest 20 snapshots. Administrative restore
  creates newer records and tombstones so an old device cannot reverse a rollback.
- localStorage remains the working copy. A single durable envelope is written
  before projections; interrupted projections recover from that envelope on open.
  Storage/quota failures stop sync. Multiple tabs merge journals and refresh views.
- Daily completed-task archival remains an archival flag, not a deletion.
- Jarvis inbox ingestion waits for the first shared download and respects existing
  task records and tombstones, preventing fresh-device reimport of deleted tasks.
- Manual backup export/import source is byte-identical to the starting build.
- Settings includes login, manual Sync, status, last-sync time and local sign-out.
- The preview bumps the service-worker cache to `myday-sync-preview-v8`, caches
  sync scripts, excludes API/auth traffic, and removes an absent icon from precache.

## Dedicated Supabase setup (still required)

1. Create a **new My Day** Supabase project. Do not use Chair OS credentials or data.
2. Disable new-user signup. Create Shannon's one email/password Auth user through
   the project administrator. Keep a password manager copy; never put the password
   in GitHub or config. Verify no other users exist and MFA/provider settings meet
   the owner's needs. Leave multi-device sessions enabled.
3. Replace `OWNER_UUID` in `supabase/001_myday_sync.sql` with Shannon's Auth user UUID
   and execute it once using the project's SQL editor. Tables have RLS enabled,
   no browser table grants/policies, and only owner-checked pull/push RPCs are
   executable by authenticated users. Anonymous and other-user access must fail.
4. In a **test copy only**, set the project URL, public anon/publishable key and
   `ownerId` in `sync/config.js`, then enable sync. Never use a service-role key.
5. Repeat all acceptance tests against this real project, including login/token
   refresh, on iPhone/iPad Safari. Local tests use embedded PostgreSQL and mocked
   Auth tokens; they do not certify a configured Supabase project or Apple devices.

Supabase references: [database functions](https://supabase.com/docs/guides/database/functions),
[row level security](https://supabase.com/docs/guides/database/postgres/row-level-security),
[sessions](https://supabase.com/docs/guides/auth/sessions).

## Test commands and evidence

`npm ci` then `npm test` runs protocol tests, actual SQL in PGlite, and two
independent Chrome browser contexts serving the app against that SQL backend.
The browser test defaults to macOS Chrome; set `MYDAY_CHROME_PATH` to a local
Chromium/Chrome executable on another machine. It uses a localhost-only server.

Covered with synthetic representative data: empty-device first download with no
upload, two-way additions, offline same-item conflicts, explicit tombstone deletes,
network failure before commit and lost response after commit, in-flight edits,
vision steps, independent study checks, habit identity, quota failures, version
conflicts, owner-only access, snapshot retention and rollback resisting stale data.

**Not yet certified:** Shannon's real dataset, actual hosted Supabase/Auth, Safari
and installed iOS PWAs. Do not describe fixture tests as the required real-data test.

## Mandatory live-release gates

- Import a COPY of Shannon's real backup into isolated profile A. Seed the test
  server with A (first pull, then a second Sync). Save the exact before dataset.
- Fresh empty profile B signs in. Assert B fills and A/server data are intact.
  Compare every item and field, not only counts. **Jarvis independently verifies
  this test and records the result.**
- Add on B, observe on A. Edit the same item offline on both; newer edit wins and
  unrelated items remain. Delete on B; inspect tombstones and observe removal on A.
- Cut network during upload, including after database commit but before response;
  verify no partial state, and retry converges without data loss.
- Test ten-plus snapshots and an administrative restore on a disposable dataset.
- Immediately before switching live, Shannon exports a **fresh iPhone backup**
  through the existing backup control and stores the file as the restore point.
- Only then configure/enable the reviewed build, merge to main, verify Pages and
  the bumped service worker on both devices, and confirm the devices converge.

## Rollback

Use the dedicated project's SQL editor as administrator to inspect
`public.myday_snapshots`. Restore a selected retained version with
`select public.myday_restore(VERSION_NUMBER);`. This preserves the current data as
an already-existing snapshot and writes a new version with newer stamps. Devices
must pull again because read receipts are cleared. Validate the restored dataset
before continuing. Retain the external iPhone backup independently of SQL snapshots.
For a frontend rollback, disable sync first and restore the previous app build with
a fresh service-worker cache version; do not erase localStorage or delete journals.

## Known operational limits

The journal and raw projections share the browser's localStorage quota. Real-data
size testing is a release gate. Snapshots deliberately retain tombstones and records;
no automated data deletion/compaction is included. Device clocks should be automatic;
logical clocks preserve observed ordering, but cannot infer true wall-clock order
between unsynchronized, incorrectly set offline clocks. Legacy records have no
historical timestamps; migration starts them at a common baseline. Seed from the
known-good phone backup before connecting other pre-existing installations.
