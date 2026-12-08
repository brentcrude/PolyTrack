# Developer guide

## Architecture

Vanilla JS, no build. Script order in `index.html`: `config.js` -> Supabase CDN -> `api.js` -> inline install -> `app.js`.

- **api.js** is the only code that knows about Supabase. It exposes `window.polytrack = { api, auth }` with camelCase objects. If `window.polytrack` already exists it does nothing, which is how tests inject a mock.
- **app.js** is the UI: hash router, views, forms. It talks only to `polytrack.api` and `polytrack.auth`.
- **styles.css**: design tokens, light and dark themes.

### Routes

| Hash | View |
| --- | --- |
| `#/` | home (track cards) |
| `#/new` | new track with its first release |
| `#/t/<trackId>` | track page, default release = newest stable, else newest dev |
| `#/t/<trackId>/r/<releaseId>` | deep link to a release |
| `#/u/<userId>` | driver page: that person's tracks and collections (their own page can create and edit collections) |
| `#/collections` | your collections, linked by the **Collections** button next to **New track** on the home page (same page as `#/u/<you>`, collections only) |

Switching release replaces the URL (no history spam); changing the hash between releases of the same track updates in place without rebuilding the page (comment drafts survive).

## Data model (supabase/schema.sql)

| Table | Notes |
| --- | --- |
| `tracks` | name (1-60), description (<=500), author, created/updated ms. |
| `track_releases` | game_version, channel `stable`/`dev`, code (<=200000), notes, generated `code_length`. Unique per (track, md5(code)). |
| `comments` | optional `release_id` (set null if that release is deleted). |
| `ratings` | one row per (track, user): `score` 1 to 5 (checkpoints 1-4, finish line = 5). Owners cannot rate their own track (RLS). |
| `announcements` | title (1-80), body (<=1000), style (`info`/`success`/`warn`/`party`/`loud`, default `loud`), optional `expires_at` (ms). Everyone reads; only admins insert (as themselves) or delete. In the realtime publication. |
| `profiles`, `admins` | display name; admin allow-list. |
| `collections` | name (1-60), description (<=300), `is_public` (private by default), author. Only the owner edits; a private collection is visible only to its owner (and admins). |
| `collection_tracks` | (collection, track) pairs with `added_at`. You may add only tracks you authored, to your own collections or to a public one (RLS). |
| `collection_summaries` view | collections plus `track_count` and `is_public`, for driver pages. `security_invoker`. |
| `track_summaries` view | one row per track for the homepage; never includes code. Also carries `difficulty`, `rating_avg`, `rating_count`. `security_invoker`. |

`tracks.difficulty` is a nullable smallint 1-5 (Easy, Medium, Hard, Expert, Extreme), set by the creator; null = not set (older tracks).

Times are server-side epoch milliseconds. A trigger bumps `tracks.updated_at` on each new release. v1's table is kept as `tracks_legacy`.

## Ratings and difficulty

- The widget (`checkpointBar` in app.js) draws four round checkpoints and a chequered finish flag. Read-only on cards and the track summary; a keyboard-accessible radio group on the track page (arrows move, Enter picks, picking your current score clears it).
- `api.rateTrack` updates the caller's row, and inserts only if none existed. It deliberately avoids a one-call upsert: an upsert rewrites `track_id`/`user_id`, which the column-level grant (`update (score)`) correctly forbids.
- Home "Top rated" sorts by a smoothed average `(sum + 3*2) / (n + 2)` so a single 5 doesn't beat many good ratings; unrated tracks sort last. The card still shows the raw average.
- Recency filter compares `updatedAt` with now (24 h / 7 d / 30 d). `updated_at` is bumped by new releases.
- Ratings failing to load never breaks the track page; they just show as empty.

## Driver pages and collections

- `#/u/<id>` loads the display name (`api.profiles`) and the person's track summaries (`api.listUserTracks`), then their collections and membership (`api.listCollections`, `api.listCollectionMembers`). Tracks, releases and comments reuse the home-page card and track page.
- `#/collections` is the same builder with its last argument set: it opens your own page with only the header and collections, no track list, and says to sign in when nobody is. That is where the home page's **Collections** button goes.
- Collections load independently of the tracks: if `supabase/update-collections.sql` has not been run yet, the page still shows the tracks and says collections could not load, rather than failing.
- Collections are private by default. Tick **Public** in the create or edit form to list the collection on your page for everyone; a public collection accepts tracks from other signed-in drivers, each of which can only add and remove tracks they authored. The collection owner can always remove any track from it.
- The create/edit/delete controls render only on your own page. Every write is also guarded by RLS: the membership insert policy requires the track to be yours and the collection to be yours or public, and the delete policy allows the collection owner, the track's author (on a public collection) or an admin.
- Another driver's tracks inside a public collection are fetched by id with `api.listTracksByIds` (`track_summaries`, so no codes), and a signed-in visitor's own tracks come from `api.listUserTracks(me)`.
- `authorSpan` links author names on cards, track pages and comments to `#/u/<id>`. On a card the link sits above the card-wide overlay link (`position: relative; z-index: 1` in `styles.css`).

## View filters (hidden drivers, undated tracks)

- Both filters are per-browser display preferences in `localStorage`, so they need no schema change and no account:
  `pt-hidden-users` holds a JSON array of driver ids and `pt-hide-undated` is `'1'` when undated tracks are suppressed.
- `isHidden(id)` and `datedOk(t)` (app.js) drive every list: `visibleTracks()` on the home page, the driver page's
  `shownTracks()` and collection membership, and the collection add picker's membership check (which uses the raw
  `U.members` rows so a hidden track is not offered twice). The track and driver pages still open when you navigate to
  them directly; they show a notice with a **Show this driver again** button instead of blanking out.
- `hideDriverButton` renders the **Hide driver** control on cards, track pages and driver pages (never for your own
  content or for a driver already hidden). Any change calls `route()`, which re-renders the current view from state.
- The home toolbar's **Hidden drivers (n)** panel lists hidden ids with their names (`fillNames`) and can restore one or
  all of them. The undated checkbox resets with **Clear filters**.
- A track is undated when `createdAt` is 0/missing (the track page shows `created unknown`). The database's normal
  `created_at` default fills it in, so this only matters for imported or legacy rows.

## Popups and announcements

- `popups.js` owns every popup (`window.Popups`; API and options in ANNOUNCING.md). It loads before app.js; app.js's `toast()` just calls `Popups.toast`, so the `#toast` element behaviour is unchanged.
- `checkAnnouncements()` (app.js) lists announcements, drops expired ones, and calls `Popups.announce` for each (oldest first). `Popups.announce` skips ids already in `localStorage` and never queues one twice. It runs at start and after every realtime event (debounced 300 ms). A failure (table missing, offline) is swallowed on purpose.
- `announcePanel()` is the admin UI on the home page; the database, not the UI, enforces admin-only writes (RLS `is_admin()`).
- Previews call `Popups.show` without an id, so they are never marked seen.
- Cards scroll internally (`max-height: 100dvh - 32px`), so long text cannot push the button off a phone screen.

## Security model

- The anon key is public. Safety comes from **Row Level Security**: everyone reads; signed-in users insert only as themselves; only the track owner can add releases or edit name/description (column-level `update (name, description)` grant); owner or admin deletes; comment authors or admins delete comments.
- Ratings: everyone reads; insert only as yourself and never on your own track; update only your own `score`; delete your own (or admin).
- Announcements: everyone reads; insert and delete require `is_admin()`; popups render text only.
- Collections: a public collection is readable by everyone; a private one only by its owner (and admins), including its membership rows. Create only as yourself; only the owner edits name, description and `is_public`, or deletes it. Adding a track requires authoring it and the collection being yours or public (one RLS policy); the collection owner, that track's author on a public collection, or an admin can remove a row.
- All user text is rendered with `textContent`; there is no `innerHTML` on user data (tested).
- The list views never download codes; a release's code is fetched only when selected.
- The repo contains no file-deletion code.

## Tests

- `tests/api.mjs`: api.js against a fake Supabase client (mapping, errors, writes refused when signed out, ratings update/insert/race, auth, install states).
- `tests/run.mjs` (includes a Popups section: queueing, Escape/backdrop rules, confetti and reduced motion, XSS, live arrival, phone fit, admin preview/send/delete): Playwright (Chromium) drives the real page against `tests/mock-backend.js`. Covers home filtering/sorting (channel, version, difficulty, recency, top rated, hardest), difficulty on create/edit, rating by mouse and keyboard, release defaults and deep links, comments, owner/admin controls, add/edit/delete, new track, live updates, XSS, 390px layout, dark mode, auth flows.
- Chromium: set `CHROMIUM=/path/to/chrome` if Playwright's own browser is not installed.
- Mock seed shape: `{ tracks, releases, comments, ratings, announcements }` (announcements: `{ id, title, body, style, createdAt, expiresAt }`; test hooks `__mock.addAnnouncement` + `__mock.emit`) (tracks may carry `difficulty`; ratings are `{ trackId, userId, score }`).
- Mock options (`window.__MOCK__`): `me`, `isAdmin`, `seed`, `names`, `auth`, `failCode`, `failList`, `noBackend`.

## Common changes

- **New field on releases**: add the column and any check in `schema.sql`, map it in `releaseOf` and the insert in `addRelease` (api.js), add a form field in `releaseFields` and display it in `renderPanel` (app.js), extend `tests/mock-backend.js`.
- **Limits** live in `MAX` in app.js and as `check` constraints in SQL; keep them in sync.
