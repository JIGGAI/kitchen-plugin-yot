# Runbook: move HMX off the You'reOnTime business API key (cutoff 2027-03-01)

You'reOnTime (YOT) is retiring the shared business API key for integrations.
From **Monday 2027-03-01** the business key no longer works for integrations.
Each tool needs its own key, created by the business owner in YOT under
**Settings → API Keys → New Key**. There are two key types:

| Type | Used for |
|---|---|
| **API** | booking and every other `/1/api/*` request |
| **Export** | paths under `/1/api/export/` (reporting and data download) |

The `APIKey` header and the base URLs do not change.

> ⚠️ **Do NOT click "Reset API Key" in YOT Business Settings until every
> integration has switched.** Reset kills the old business key immediately and
> takes the HMX dashboard, payouts, and every sync down with it.

## What HMX uses the key for

Only `kitchen-plugin-yot` holds or sends a YOT key. The HMX BFF (`server.js`)
and the other HMX kitchen plugins (recruiting, notifications, reviews, auth,
and the rest) proxy `/api/yot/*` or read the YOT SQLite cache, so they never
see the key.

| Consumer | Endpoint family | Key type | Config slot |
|---|---|---|---|
| `src/drivers/yot-client.ts`: `/business`, `/locations`, `/{loc}/services`, `/{loc}/staff`, `/staff/profile/{id}`, `/appointmentsrange`, `/clients`, `/client/{id}`, `/client/save` | `/1/api/*` | API | `apiKey` |
| `yotFetch()` for any `/1/api/export/*` path (no production caller today), plus `scripts/characterize-clients.ts` export probe | `/1/api/export/*` | Export | `exportApiKey`, falling back to `apiKey` |
| Report parameter discovery (`Key` parameter sent to `youreontime-reports.azurewebsites.net`): revenue facts, DSS and DSS totals, staff cashout, staff timecards, staff retention, promotion usage, new clients, and the handler's report routes | Telerik report server | **Not stated by YOT. Verify on switch.** | `reportKeySlot`: `'api'` (default) or `'export'` |
| `src/drivers/yot-mvc-client.ts` (roster, holidays, franchises) | MVC web app | none: uses the session cookie | not affected |

## Config

The `yot` entry in `plugin_config` (one per team DB at
`~/.openclaw/kitchen/plugins/yot/yot-<teamId>.db`):

```jsonc
{
  "apiKey": "…",           // API-type key (today: the legacy business key)
  "exportApiKey": "…",     // optional Export-type key; unset → export calls use apiKey
  "reportKeySlot": "api",  // optional; "export" sends exportApiKey as the report Key
  "baseUrl": "…", "mvcCookie": "…", "mvcUserName": "…", "mvcPassword": "…", "mvcOrganisation": "…"
}
```

With only `apiKey` set, behaviour is the same as before this change.

## Diagnostic

`GET /api/plugins/yot/keys/health?team=<teamId>` reports:

- whether each slot (`apiKey` and `exportApiKey`) is configured,
- the slot each request family (`api`, `export`, `report`) prefers and the slot it actually uses,
- `usingFallback` when export calls are still riding on `apiKey`.

It never returns key values, lengths, or prefixes.

## Procedure

### 1. Charles creates the keys (YOT business owner)

In YOT, go to **Settings → API Keys → New Key** and create two keys, both named
**"HMX Dashboard"**:

1. one **API** key,
2. one **Export** key.

The plugin's REST calls need the API key. We ask for the Export key as well,
because YOT has not said which type the report server's `Key` accepts, and
every dashboard report depends on that server.

### 2. Get the keys to RJ safely

Charles passes the keys to RJ through the team secret store, or reads them to
RJ live for RJ to enter in step 3. **Never send them by email, chat, ticket,
commit, or screenshot.**

### 3. RJ enters the keys (per team DB that has a `yot` config)

> ⚠️ `POST /config` with `{ "yot": {…} }` **replaces the whole `yot` object**,
> which would wipe `mvcUserName`, `mvcPassword`, `mvcCookie`, and the other
> fields. Use the merge below. Also avoid `GET /config`: it returns the stored
> keys in plain text.

Run this on the plugin host from the installed plugin directory (where
`better-sqlite3` resolves). It prompts without echoing anything, merges only
the key slots, and keeps the keys out of shell history:

```bash
ls ~/.openclaw/kitchen/plugins/yot/     # yot-<teamId>.db: repeat for each team with a yot config
read -rp  'Team id: ' YOT_TEAM
read -rsp 'New API-type key: ' YOT_NEW_API_KEY; echo
read -rsp 'New Export-type key: ' YOT_NEW_EXPORT_KEY; echo
YOT_TEAM="$YOT_TEAM" YOT_NEW_API_KEY="$YOT_NEW_API_KEY" YOT_NEW_EXPORT_KEY="$YOT_NEW_EXPORT_KEY" node -e '
const Database = require("better-sqlite3");
const path = require("path"), os = require("os");
const team = process.env.YOT_TEAM;
const db = new Database(path.join(os.homedir(), ".openclaw/kitchen/plugins/yot", `yot-${team}.db`), { fileMustExist: true });
const row = db.prepare("SELECT value FROM plugin_config WHERE team_id=? AND key=?").get(team, "yot");
if (!row) throw new Error("no yot config for " + team);
const cfg = JSON.parse(row.value);
cfg.apiKey = process.env.YOT_NEW_API_KEY;
cfg.exportApiKey = process.env.YOT_NEW_EXPORT_KEY;
db.prepare("UPDATE plugin_config SET value=?, updated_at=? WHERE team_id=? AND key=?")
  .run(JSON.stringify(cfg), new Date().toISOString(), team, "yot");
console.log("updated", team, "slots: apiKey, exportApiKey");
'
unset YOT_NEW_API_KEY YOT_NEW_EXPORT_KEY
```

The plugin reads config from the DB on every request and job run, so no
restart is needed. Jobs that are already running finish on the old key.

### 4. Verify (before 2027-03-01)

1. `GET /keys/health?team=<teamId>` returns `ok: true`, both slots configured, and `usingFallback: false` for `export`.
2. `GET /ping?team=<teamId>` returns `yot.ok: true`. This proves the API key on `/1/api/business`.
3. Trigger one report-backed refresh (for example, the promotion usage or revenue facts sync). If it fails with an auth or Key error, set `"reportKeySlot": "export"` using the same merge pattern, then re-run. Record which type worked in the plugin ticket.
4. In YOT, check **Settings → API Keys**: the **"Last Used"** column must show recent use for the new key(s). Only an Export key whose report path is set to `export` will show use. Otherwise its Last Used stays empty, which is expected because no production code calls `/1/api/export/*` yet.
5. Only after every integration shows its new key in "Last Used" may Charles consider **Reset API Key**. HMX does not need the reset, so leaving the old key alone until the cutoff is fine.

### Rollback

Until anyone clicks Reset, the business key still works. To roll back, merge
the old key back into `apiKey` and remove `exportApiKey` (or set it to empty)
using the same pattern.
