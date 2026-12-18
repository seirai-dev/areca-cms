# Image optimizer

Status: agreed 18 Dec 2026. Built in three stacked PRs (see "Delivery").

## Problem

Editors upload very large images (multi-MB phone photos, uncompressed PNG
screenshots). They slow the CMS, the editor preview and every client site that
pulls them. Nothing re-encodes uploads today: `uploadAsset()` stores the bytes
as-is, and only thumbnails are derived on demand.

## Outcome

Every raster image in the media library is converted to WebP, resized when it is
too large, and swapped in wherever content uses it. Nobody has to do anything:
editors see a quiet "Optimizing" status, client sites get the new files at their
next normal go live, and the agency runs, watches and tunes the optimizer from
one agency screen.

## Decisions

| # | Decision |
|---|----------|
| D1 | Encode with sharp: WebP, `quality` 80 (setting), `lossless: false`, `withoutEnlargement: true`. Resize only when the longest edge is over `maxEdge` (default 1920). A "scale small images by N%" setting exists and defaults to 0. |
| D2 | Apply EXIF orientation (`.rotate()`), convert to sRGB, strip all other metadata (GPS, camera). Keep alpha. |
| D3 | Try every JPEG, PNG and WebP whatever its size. Keep the result only when it is **strictly smaller** than the input; otherwise the job ends as `skipped` ("Already optimal") and the asset keeps its file. |
| D4 | Never touch GIF, SVG, PDF, or animated input (`pages > 1` from sharp metadata for animated WebP; an `acTL` chunk before the first `IDAT` for APNG, which sharp reads as one page). These end as `skipped` without encoding. |
| D5 | The optimized file is written under a **new key** `<org>/<uuid>.webp`. Keys are served `immutable` for a year, so bytes under an existing key are never replaced. |
| D6 | **Originals are kept forever.** The asset row points at the WebP and remembers the original in `original_*` columns. The original object is never deleted while the asset exists, so every old URL (older publications, rollbacks, hot links) keeps working. Deleting the asset deletes the original, the current file and any retired WebPs. |
| D7 | The asset id never changes, so image fields, `seo.ogImage` and globals need no rewrite. Rich-text image `src` values contain the storage key, so they are rewritten **silently in place**: `entry.draftData`, `publishedData`, `scheduledData`, global data, `entryRevision.data` and archived content. No new revision, no status change, no `updatedAt` bump, nothing in pending changes, no activity entry. Publications (snapshots) are never rewritten. |
| D8 | Live sites switch at their next normal go live. The optimizer never starts a go live. The agency overview shows how many sites still serve original files until their next go live. |
| D9 | Uploads save the original immediately and enqueue an `upload`-lane job (when upload optimizing is on and the client is not opted out). The editor can use the image right away; the swap rewrites any references made meanwhile. |
| D10 | One job table, two lanes: `upload` (default concurrency 1) and `library` (default 2). Limits hold across all replicas. Upload jobs are claimed before library jobs. The library lane can be paused, resumed and cancelled. |
| D11 | Retries: 3 retries with 1 min, 5 min, 15 min backoff, then `failed`. The original stays in use on failure. |
| D12 | Library runs: scope is all clients, chosen clients, or chosen sites. A site means the assets its content references (entries, globals, revisions; not only publications) plus assets with `originSiteId` = the site. A dev environment shares its production client's media. |
| D13 | Two run modes. **Optimize new images** (default) queues only assets never optimized (`optimization_status` in `none` / `failed`). **Re-optimize from originals** re-encodes every in-scope asset from its original with current settings and retires the previous WebP. |
| D14 | A retired WebP is deleted only when no publication, revision, draft, scheduled or archived content references its key. A periodic sweep re-checks retired files and deletes them through the existing storage-cleanup queue. |
| D15 | The agency can **restore the original** of one asset (History tab). That swaps the row back to the original key, rewrites references the same silent way, retires the WebP (D14) and sets `optimization_keep_original` so no run touches it again. |
| D16 | Clients can be marked **Do not optimize** in the client settings (agency admins only, logged in activity). While on: uploads are not queued; library runs skip the client (shown as "Not optimized (client setting)" in the picker). Turning it on offers "Also restore originals for this client's N optimized images", which queues `restore` jobs in the library lane. Turning it off starts nothing. |
| D17 | Settings are global and apply to new jobs only. Optimized images are never re-encoded except through a "Re-optimize from originals" run. |
| D18 | Editors see: "Optimizing" on library tiles and picker tiles while a job is queued or running; "Optimized" in the asset detail panel afterwards. No sizes, percentages or failures. |
| D19 | History keeps finished jobs for 90 days. Failed jobs stay until retried or dismissed. Every asset row keeps its current status and last result. |
| D20 | MCP tools do not change. |

## Data model

`asset` gains:

- `original_storage_key text`, `original_mime_type text`, `original_size integer`,
  `original_width integer`, `original_height integer`: null until the first
  successful optimization, then set once and never changed.
- `optimization_status text not null default 'none'`:
  `none | queued | running | optimized | skipped | failed`. `skipped` means the
  last attempt found nothing to gain (D3) or the type is excluded (D4).
- `optimization_keep_original boolean not null default false` (D15).
- `optimized_at timestamptz`, `optimization_result jsonb` (last result: before/after
  size and dimensions, settings used).

`organization` (client) gains `image_optimization_disabled boolean not null default false` (D16).

New tables:

- `image_optimizer_settings`: singleton like `mail_settings`. `upload_enabled`,
  `max_edge`, `quality`, `small_scale_percent`, `upload_concurrency`,
  `library_concurrency`, `library_paused`, `updated_by`, `updated_at`.
  Missing row = defaults.
- `image_optimization_run`: `id`, `mode` (`new | reoptimize | restore`),
  `scope jsonb` (`{ kind: 'all' } | { kind: 'clients', ids } | { kind: 'sites', ids }`),
  `status` (`active | cancelled | done`), `created_by`, `created_at`, `finished_at`,
  and queued/done/skipped/failed counts (or derive them from jobs).
- `image_optimization_job`: `id`, `asset_id` (FK, cascade), `organization_id`,
  `run_id` (nullable), `lane` (`upload | library`), `kind`
  (`optimize | reoptimize | restore`), `status`
  (`queued | running | done | skipped | failed | cancelled`), `attempts`,
  `next_attempt_at`, `lease_until`, `before_size`, `after_size`, before/after
  width and height, `error`, `skip_reason` (why a `skipped` job kept the file),
  `created_at`, `started_at`, `finished_at`.
  A partial unique index allows at most one `queued`/`running` job per asset.
- `asset_retired_file`: `id`, `asset_id` (FK cascade), `organization_id`,
  `storage_key`, `retired_at`, `last_checked_at`. A row per previous WebP
  waiting for D14.

Migration via drizzle-kit, next number after `0051`.

## Engine

`server/image-optimizer/encode.ts`: pure `optimizeImage(bytes, settings)` →
`{ kind: 'optimized', bytes, width, height, size } | { kind: 'skipped', reason }`.
Uses the same sharp safety limits as `image-validation.ts` (`limitInputPixels`,
`failOn`). Unit tested with fixture images.

`server/image-optimizer/swap.ts`: the commit step, shared by optimize, re-optimize and restore.

1. Write the new object (`beginObjectUpload` / `put` / `completeObjectUpload`
   pattern from `uploadAsset`). Restore writes nothing: it targets the original key.
2. One transaction: `assetExclusiveLock(tx, org)` first (it excludes every
   attacher, so no save adds a reference to the old key mid-rewrite). A worker
   swap then locks its job row and abandons the swap (`stale`) unless its claim
   still owns the job (`running`, same attempt). The organization row is read
   FOR KEY SHARE; an encoded target for a client marked "Do not optimize" is
   abandoned (`client_opted_out`). Reload the
   row, abort if the asset is gone or now `keep_original` (for optimize jobs);
   set `original_*` on first optimization; update `storage_key`, `mime_type`,
   `size`, `width`, `height`, `original_filename` (extension → `.webp`, or back
   to the original's on restore), status, result. Rewrite references (D7) by
   replacing the old key with the new key inside the jsonb text of rows of this
   organization that contain the old key. If the previous key was a WebP (not the
   original), insert an `asset_retired_file` row. A worker swap writes its
   job's `done` row in the same transaction.
3. On any failure after step 1, compensate the uploaded object
   (`compensateObjectUpload`).

The transaction must not write link-index rows (it only changes image `src`).

## Serving

- The file route keeps serving any key that exists in storage. Content type:
  look the row up by `storage_key` **or** `original_storage_key`, falling back to
  the object's content type / extension, as today.
- Thumbnails (`thumbnail.ts`) look the asset up by `storage_key`; extend the
  lookup to `original_storage_key` and retired keys so old URLs keep getting
  thumbnails.
- `referencesAsset` / `mayReferenceAssets` / `assetUsage` must treat the current
  key, the original key and retired keys as references to the same asset.
- Entry and section saves store rich-text asset URLs canonical: an image `src`
  or asset link `href` naming an asset by a percent-encoded key, its original
  or a retired key is rewritten to `/api/assets/file/<current key>` under the
  save's asset lock (`checkContentOwnership`), so stale editor tabs never put
  old keys back and the sweep's literal key check sees every use.

## Worker

`server/image-optimizer/worker.ts` starts from `startWorker()` alongside the
publishing loops and follows their pattern (`busy` flag per loop):

- **Claim:** in one transaction take `pg_advisory_xact_lock(hashtext('image-optimizer-claim'))`,
  count jobs of the lane with `status = 'running' and lease_until > now()`, and
  claim up to `concurrency - running` queued jobs (`next_attempt_at <= now()`,
  `FOR UPDATE SKIP LOCKED`), upload lane first. Library lane claims nothing when
  `library_paused`. Set `lease_until`, keep it renewed while encoding.
- **Recover:** jobs `running` with an expired lease go back to `queued`
  (counts as an attempt).
- **Process:** read the source (original for re-optimize; current file
  otherwise), encode, swap. Errors: schedule retry per D11, else `failed`.
  Set the asset's `optimization_status` with every job transition.
- **Sweep:** every few minutes, check up to N `asset_retired_file` rows
  (oldest `last_checked_at` first) and delete unreferenced ones via
  `storage_object_deletion`.
- **Prune:** finished jobs older than 90 days (D19).

## Agency screen

`/agency/image-optimizer`, nav item between Mail and Connect AI. Every server fn
is `requireAgencyAdmin` and gets a row in the authz matrix. Tabs:

- **Overview**: now running (asset thumbnail, client, lane), queued per lane,
  total space saved, a per-client before/after bar (optimized / remaining /
  not optimized), "N sites serve originals until their next go live",
  "Run optimizer" button. Polls every 3 s while anything is queued or running.
- **Queue**: queued and running jobs, lane filter; pause/resume library lane;
  cancel a run or a queued job.
- **History**: done / skipped / failed jobs with before → after size; filter by
  status and client; Retry and Dismiss on failed; Restore original on done.
- **Settings**: upload optimizing on/off, max edge, quality, small-image scale %,
  concurrency per lane (1–3 each, total ≤ 4).

Run dialog: scope (all / clients / sites, multi-select pickers; opted-out
clients disabled with "Not optimized (client setting)") and mode (D13).

Client settings: "Do not optimize images" switch with the D16 confirm dialog.

Visual direction: the existing CMS design system (tokens in `styles.css`, Inter
and Plex Mono, Phosphor icons, `components/ui`). The one memorable element is
the Overview space-saved readout with per-client before/after bars filling as
the queue works.

## Editor surfaces

Library tile, image picker tile and image well: a quiet "Optimizing" pill while
`optimization_status` is `queued` or `running`; library queries poll while any
visible asset is in those states. Asset detail panel: "Optimized" when
`optimized`. Nothing else (D18).

## Delivery

1. `feat/image-optimizer-engine`: schema and migration, encode, swap, worker
   claim/recover/process for the upload lane, enqueue on upload, serving and
   usage changes, editor "Optimizing"/"Optimized" status, tests.
2. `feat/image-optimizer-library`: runs and scopes, library lane, re-optimize
   from originals, retired-file sweep, restore original, client opt-out data
   and enqueue rules, history prune, tests.
3. `feat/image-optimizer-agency`: agency screen, client "Do not optimize"
   switch, nav, i18n (en/nl/tr), docs page in `apps/docs`, e2e smoke.
