# Branch deposit export workflow

Nightly export script for turning the YOT `StaffCashoutReport` into a Branch-ready CSV.

## What it does

For a target date, the script:

1. Pulls the Telerik `StaffCashoutReport` using the same report client flow used by the other YOT report jobs.
2. Reads the matching date tab from the Google Sheet `Branch Daily Totals`.
3. Matches report staff rows back to Branch rows by name, with a small fuzzy fallback for middle names / nickname-style first names.
4. Cross-references staff IDs against the Google Sheet `Loan / Coverage Repayment/ Garnishments` → `GARNISHMENTS` tab. Matching rows have their payout reduced by the listed percentage.
5. Rewrites the `GARNISHMENTS PAYOUTS` tab in that same sheet for the target date with the withheld garnishment amounts.
6. Exports a CSV with:
   - `STAFF ID`
   - `FIRST NAME`
   - `LAST NAME`
   - `TYPE` (`Deposit`)
   - `AMOUNT` (YOT bank-to-bank amount)
   - `TRANSACTION ID`
   - `LOCATION`
7. Writes a diagnostics JSON beside the CSV so unmatched names, garnishment adjustments, and negative/non-positive amounts are visible.

## Command

```bash
cd ~/kitchen-plugin-yot
npm run export:branch-deposits -- --date=2026-05-05
```

## Defaults

- Team: `hmx-marketing-team`
- Organisation: `11082`
- Google account: `govna.assistant@gmail.com`
- Branch sheet: `1jIFWOMmvMVbGULUbDpEqV2e6CsXy_DzhBrCorV9H-EA`
- Output dir: `/Users/hairmx/hmx-reports`

## Output files

For `--date=2026-05-05` the script writes:

- `/Users/hairmx/hmx-reports/branch-deposits-2026-05-05.csv`
- `/Users/hairmx/hmx-reports/branch-deposits-2026-05-05.diagnostics.json`

## Notes

- Rows with zero/negative bank-to-bank amounts are excluded from the CSV and listed in diagnostics.
- If the Branch sheet already contains duplicate placeholders for the same staff/location, the script keeps the strongest row and drops weaker duplicates.
- Weekend / multi-day sheet tabs like `5/2-3/26` are supported.

## Runtime status and continuous reconciliation

The payout pipeline writes one atomic status file per disbursement group:

- `/Users/hairmx/hmx-reports/payout-runtime-status-corp.json`
- `/Users/hairmx/hmx-reports/payout-runtime-status-hmx-group.json`

`GET /payouts/status` combines these files for the Payouts tab. The dashboard
polls every 30 seconds and shows the lightweight YOT Reports API probe
separately from the real `StaffCashoutReport` query. This distinction matters:
the reports host can accept a client connection while `/instances` still fails
with a SQL execution timeout.

`scripts/payout-reconciler.ts` is the durable delivery controller. One launchd
job runs per group every five minutes. On each pass it:

1. probes the YOT Reports API with a ten-second timeout;
2. retains an unresolved target date across midnight/reboot;
3. verifies the final diagnostics file with the strict `payoutAlreadySent`
   check;
4. starts the export when due and unsent;
5. leaves failures pending so the next pass tries again; and
6. stops permanently for that date only after the real recipient has a
   `disbursementsEmailStatus: sent` diagnostic.

The export's existing 50-minute in-run retry window remains. The reconciler is
the outer safety loop: if that full run exhausts its retries, the next
five-minute launchd pass starts another run. Both layers use the same per-group
lock and `--skip-if-sent`, so they cannot overlap or duplicate a successful
email/Sheets write.

### Launchd deployment

Canonical templates live in `launchd/`:

- `com.hairmx.branch-deposit-export.plist`
- `com.hairmx.branch-deposit-export-hmxgroup.plist`
- `com.hairmx.branch-deposit-reconciler.plist`
- `com.hairmx.branch-deposit-reconciler-hmxgroup.plist`

Back up the live payout launch agents before installing these templates. Keep
the exact initial calendar launches (CORP 21:00 Mon-Sat / 16:00 Sun; HMX Group
21:10 Mon-Sat / 16:10 Sun), but remove their old fixed 21:30/22:15/23:00 and
21:40/22:25/23:10 catch-up entries after the reconcilers are loaded. The
five-minute reconcilers replace those bounded catch-ups and continue until the
delivery diagnostic is sent.

Do not seed a historical backlog. A new reconciler installation adopts only
the most recent scheduled date (today after its due time, otherwise yesterday);
after that, the status file is the durable pending ledger.
