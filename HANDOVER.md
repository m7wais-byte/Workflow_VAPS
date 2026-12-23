# VAPS Central: Technical Handover

Workflow · PVT Lab & Sampling. Version 1.0 · 23 December 2026 · For the person who maintains the system

This document gives the whole picture and the commands you need. The detail stays in the repository documents named in each section. It contains no passwords, tokens or private links.

## 1. The system in one page
| Part | What it is |
|---|---|
| Application | React app served by a Cloudflare Worker (built with vinext) |
| Worker | `vaps-workflow-test` |
| Database | Cloudflare D1, `vaps-test-db`: jobs, settings, accounts, sessions, audit log |
| Files | Cloudflare R2, `vaps-test-files`: uploads and staff photos |
| Email | Microsoft Graph, sent from bsg@visionaps.com |
| File copies and backups | One OneDrive for Business account, connected by MA001 |
| Bot check at sign-in | Cloudflare Turnstile |
| Staff address | `https://central.vapsgateway.com` |
| Source code | GitHub: `m7wais-byte/Workflow_VAPS` |

The names contain "test" because they were created for the pilot. This is the system staff use. Changing the names means a new Worker, database and bucket, and a move of the data; it is not needed.

GitHub Pages also publishes a separate browser-only demo from `main`. It has no real accounts or records.

## 2. Code
| Folder | Content |
|---|---|
| `app/` | Screens, workflow rules and `app/api/` (server routes) |
| `server/` | Sign-in, permissions, storage, email, OneDrive, backup |
| `worker/index.ts` | Entry point: web requests and the nightly schedule |
| `drizzle/` | Database migrations, applied in order |
| `scripts/backup/` | Manual backup and restore |
| `tests/` | Automated tests |

The same workflow rules run in the browser and again on the server. The server decides. Every change to a job carries its revision number, so an old copy never overwrites a newer one.

**Work on a computer** (Node 22.13 or later):

```
npm ci
npx tsc --noEmit -p .
npm run test:pages
npm run dev
```

`DOCKER.md` describes the same with Docker.

## 3. Deploy a change
1. Merge the change into `main` through a pull request.
2. Make a manual backup (section 5).
3. Merge `main` into `deploy/test` and push it. GitHub Actions then runs: type check, tests, build, database migrations, deploy.
4. Open `/api/deployment` on the site and check the commit.

```
git fetch origin
git switch deploy/test
git merge origin/main
git push origin deploy/test
```

**Roll back:** Cloudflare → Workers & Pages → `vaps-workflow-test` → Deployments. This returns the code only. Migrations are not undone. They only add to the database, so older code still works.

Details: `DEPLOY-CLOUDFLARE.md`.

## 4. Server settings
Cloudflare → Workers & Pages → `vaps-workflow-test` → Settings → Variables and Secrets. They stay in place after every deploy. Press **Deploy** after a change.

| Name | Type | Purpose |
|---|---|---|
| `APP_ORIGIN` | Text | Allowed addresses, separated by commas. The first one is used for links in emails |
| `TURNSTILE_SITE_KEY` | Text | Bot check |
| `TURNSTILE_SECRET_KEY` | Secret | Bot check |
| `MAIL_PROVIDER` | Text | `graph` turns email on |
| `GRAPH_TENANT_ID`, `GRAPH_CLIENT_ID` | Text | Microsoft app for email |
| `GRAPH_CLIENT_SECRET` | Secret | Microsoft app for email. **Expires** |
| `MAIL_ALLOWED_RECIPIENTS` | Text | Who may receive email. `*` means everyone |
| `NOTIFY_STAFF` | Text | `assignment,review,returned` |
| `NOTIFY_CLIENT` | Text | Client emails. Not set means off |
| `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_TENANT_ID`, `ONEDRIVE_ACCOUNT` | Text | OneDrive connection |
| `ONEDRIVE_PARENT_URL` | Secret | The folder that holds the job folders |
| `ONEDRIVE_TOKEN_KEY` | Secret | Encrypts the OneDrive sign-in. If it changes, MA001 must connect again |

Optional, with defaults: `AUTH_SESSION_IDLE_MINUTES` (120), `AUTH_SESSION_MAX_HOURS` (12), `INVITE_TTL_HOURS` (72).

`ADMIN_SETUP_TOKEN` is used only to create MA001 in an empty database. Remove it afterwards.

GitHub → Settings → Secrets and variables → Actions holds `CLOUDFLARE_API_TOKEN` (**expires**) and `CLOUDFLARE_ACCOUNT_ID`.

Details: `EMAIL-SETUP.md`, `ONEDRIVE-PILOT.md`, `AUTHENTICATION.md`.

## 5. Backup and restore
| Copy | When | Kept | Use it for |
|---|---|---|---|
| OneDrive `Backups` | Every night at 02:00 Oman time | Daily 60 days, monthly 12 months | Loss of the database, files or Cloudflare account |
| D1 Time Travel | Always on | 30 days | A mistake in the database |
| Manual script | Before each deploy | As long as you keep it | A safe point before a change |

A backup folder without `manifest.json` is not complete. Sessions, codes and the OneDrive sign-in are left out on purpose. Worker settings and secrets are not in any backup: keep them in the VAPS password manager.

**Manual backup**

```
npx wrangler login
node scripts/backup/backup.mjs --remote --db vaps-test-db --bucket vaps-test-files --out <folder>
```

**Undo a mistake in the database** (this replaces the live database):

```
npx wrangler d1 time-travel restore vaps-test-db --timestamp=<unix seconds>
```

**Restore from OneDrive**

1. Download `Backups/daily/<day>` and `Backups/files`, and keep the folder structure.
2. Create a new database and a new bucket, for example `vaps-restore-db` and `vaps-restore-files`.
3. Run the restore. It writes only into an empty database, then checks every table count and every file.
4. To use the restored copy, change `VAPS_DEPLOY_D1_NAME` and `VAPS_DEPLOY_R2_BUCKET` in `.github/workflows/deploy-test.yml` and deploy.
5. Staff sign in again, and MA001 connects OneDrive again.

```
npx wrangler d1 create vaps-restore-db
npx wrangler r2 bucket create vaps-restore-files
node scripts/backup/restore.mjs --remote --db vaps-restore-db --bucket vaps-restore-files --in Backups/daily/<day>
```

**What has been tested:** a nightly-style backup of the live data was restored on a local computer, and all 19 tables and 15 files matched. OneDrive was simulated in that test. A restore into a new Cloudflare database has not been run yet; do it as the first 3-monthly restore test.

## 6. Security
- Passwords are stored as hashes. Sessions are kept on the server and end after 2 hours idle or 12 hours. After 5 wrong passwords an account waits 15 minutes.
- Accounts are by invitation only. Permissions are checked on the server for every request.
- Every sign-in, account change and workflow step is written to the audit log.
- The repository is **public**. Never commit records, staff email addresses, photos, secrets or the OneDrive folder link.
- Cloudflare, GitHub, Microsoft 365 and the domain should each have two VAPS administrators with two-step verification.

## 7. Dates to watch
| Item | Where to see the date | If it expires |
|---|---|---|
| Cloudflare token (`CLOUDFLARE_API_TOKEN`) | Cloudflare → My Profile → API Tokens | Deploys fail. The site keeps working |
| Email secret (`GRAPH_CLIENT_SECRET`) | Microsoft Entra → App registrations → Certificates & secrets | All email stops, password codes included |
| Domain `vapsgateway.com` | The domain's registrar | The staff address stops |
| Cloudflare Workers Paid plan | Cloudflare → Billing | The service is limited and sign-in may fail |

Put each date in a shared VAPS calendar with a reminder one month before.

## 8. When something fails
| Problem | First check |
|---|---|
| The site does not open | Cloudflare → `vaps-workflow-test` → Logs and Deployments. Roll back if it began after a deploy |
| "The security check could not be verified" | Turnstile keys and the widget's list of addresses. Deleting `TURNSTILE_SECRET_KEY` turns the check off |
| No email is sent | Email log in the app, then the expiry of `GRAPH_CLIENT_SECRET` |
| OneDrive "not connected" | MA001 presses **Connect OneDrive** in any job |
| Backup failed | Settings → Sign-in accounts → Backups shows the reason. Usually OneDrive is not connected |
| Deploy failed | GitHub → Actions. The live site is still the previous version, unless the last step failed after the migrations |
| MA001 cannot sign in | **Forgot your password**, with the mailbox of MA001 |

## 9. Known limits
- **Validation of samples and tests:** the system records approvals. It does not check laboratory values or read workbooks.
- **Drivers** do not sign in. Their name is recorded on the job.
- **One OneDrive account** holds the copies. If it is closed or its sign-in is revoked, copies and backups stop until MA001 connects another.
- **Audit log:** there is no screen for the full log. Read the `audit_log` table in Cloudflare D1.
- **Address on visionaps.com** is not set up. It would need a DNS record where that domain is managed.

## 10. To confirm at closing
This version was written before the final release. At closing, confirm each line and write the date.

| Item | Done on |
|---|---|
| Account activation, final close, session warning and nightly backup are deployed | |
| First nightly backup seen in OneDrive, with `manifest.json` | |
| `Backups` folder open to administrators only | |
| Cloudflare Access removed after the sign-in test | |
| Old `workers.dev` address turned off | |
| `vapsgateway.com` sends visitors to `central.vapsgateway.com` | |
| Trial jobs removed after written approval | |
| Builder's access to GitHub, Cloudflare and Microsoft removed | |
| Second VAPS administrator added to each service | |
