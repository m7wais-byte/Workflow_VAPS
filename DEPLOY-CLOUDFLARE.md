# Private test deployment on Cloudflare

The Sites edition runs on a **VAPS-owned Cloudflare account** as a private test environment. GitHub Actions deploys it from this repository. It holds **sample data only**, and MA001 is the Administrator.

| Piece | Name | Notes |
|---|---|---|
| Worker (the app) | `vaps-workflow-test` | Address: `https://central.vapsgateway.com`. The `workers.dev` address is turned off by the build (`vite.config.ts`, `workers_dev: false`), so the steps below that use it apply only to a new environment, before it has a domain of its own |
| D1 database | `vaps-test-db` | Jobs, settings, accounts, sessions, audit log |
| R2 bucket | `vaps-test-files` | Uploaded files (workbooks, G-sheets, report documents, staff profile photos) |
| Deploy workflow | `.github/workflows/deploy-test.yml` | Runs on every push to the `deploy/test` branch |

The workflow never creates the database or the bucket. If either is missing it stops and names what to create, so a typo can never start an empty database.

## 1. One-time setup (VAPS Cloudflare account owner)

1. **Account.** Create the Cloudflare account with a VAPS-owned mailbox, not a personal one, and turn on two-factor authentication. Later, add a second VAPS administrator as a member.
2. **Plan, R2 and workers.dev subdomain.**
   - **Workers Paid:** go to *Workers & Pages → Plans* and choose **Workers Paid** (minimum $5 per month). The free plan allows 10 ms of CPU per request. Password checks take close to that, so sign-in could fail on the free plan.
   - **R2:** go to *R2* and complete the R2 checkout. Cloudflare requires an R2 subscription even within its free tier of 10 GB.
   - **workers.dev subdomain:** open *Workers & Pages* once and choose the account's workers.dev subdomain, for example `vaps`. Deploys fail until one exists.
3. **Database and bucket.** Create them once; leave the location automatic.
   - **D1:** *Storage & Databases → D1 → Create* → name `vaps-test-db`.
   - **R2:** *R2 → Create bucket* → name `vaps-test-files`.
   - Or, from a computer signed in with `npx wrangler login`: `npx wrangler d1 create vaps-test-db` and `npx wrangler r2 bucket create vaps-test-files`.
4. **API token for GitHub Actions.**
   - Go to *My Profile → API Tokens → Create Token → Create Custom Token*.
   - Permissions, all at **Account** level:
     - Workers Scripts · Edit
     - D1 · Edit
     - Workers R2 Storage · Edit
     - Account Settings · Read
   - Account resources: **Include → the VAPS account only**. No zone permissions are needed.
   - Set an expiry, for example 6 months, and put a renewal reminder in the calendar.
   - This permission list is our best reading of Cloudflare's documentation. If the first run fails with an authentication error, add the permission it names.
   - Add two **repository secrets** in the GitHub repository that runs the deploy workflow: *&lt;owner&gt;/&lt;repo&gt; → Settings → Secrets and variables → Actions → New repository secret*:
     - `CLOUDFLARE_API_TOKEN`: the token value.
     - `CLOUDFLARE_ACCOUNT_ID`: from the right-hand column of the account's *Overview* page.
   - If the token's owner (VAPS) is not an admin of that repository, either add them as a collaborator so they paste it in themselves, or have them type it in during a screen share. Never send it through chat, email, a ticket or a file.
5. **Make sure GitHub Actions can run the deploy workflow (repository admin).**
   - In the main repository, Actions is already on, and `pages.yml` keeps publishing the GitHub Pages demo; leave it as it is.
   - In a private copy that should not publish the Pages demo: turn Actions on, then turn `pages.yml` off straight away, with no push in between. `pages.yml` only runs on a push to `main`.
   - In GitHub: *Settings → Actions → General → Allow all actions → Save*, then *Actions → Deploy GitHub Pages → ⋯ → Disable workflow*.
   - Or with the GitHub CLI, signed in as a repository admin:
   ```bash
   gh api -X PUT repos/<owner>/<repo>/actions/permissions -F enabled=true
   gh workflow disable pages.yml -R <owner>/<repo>
   ```

## 2. First deploy (in this order)

1. **Deploy.** A deploy starts only from a push to `deploy/test` made *after* Actions is on. Earlier pushes are never run, and the workflow has no "Run workflow" button because it is not on `main`. Start the first deploy with an empty commit:
   ```bash
   git switch deploy/test
   git commit --allow-empty -m "Trigger first test deploy"
   git push private deploy/test
   ```
   - Each run does: type check → tests → find the database and bucket → build → apply migrations → deploy.
   - The run's summary shows the address.
2. **Protect it before anything else.**
   - Go to *Workers & Pages → vaps-workflow-test → Settings → Domains & Routes → workers.dev* and turn on **Cloudflare Access**.
   - Limit the policy to the pilot testers' email addresses.
   - Check it: open the address in a private window. It must ask for an Access sign-in first.
3. **Address.** Go to *Settings → Variables and Secrets* and add `APP_ORIGIN` as **Text**, set to the workers.dev address. Links in invitations and emails are built from it.
4. **Administrator setup secret.**
   - Add `ADMIN_SETUP_TOKEN` as a **Secret**, at least 32 characters. Generate it with `openssl rand -base64 48`.
   - A value shorter than 32 characters turns setup off; this is what stopped the earlier Sites pilot.
5. **Check, then create MA001.**
   - Open `<address>/api/deployment`. Expect:
     - `build`: the deployed commit.
     - `bindings`: `DB` and `FILES` both `true`.
     - `appOrigin`: the address.
   - Then open `<address>/#setup`, enter the secret and choose MA001's password.
6. **Remove `ADMIN_SETUP_TOKEN`.** Setup also closes by itself once MA001 exists.
7. **Prepare the empty database for a test job.** These were found in the local end-to-end walk.
   - **Cylinders:** every cylinder starts *Not checked*, and a job can only use *Ready* ones. A sampling employee checks at least one in *Sampling → Cylinders → Check cylinder*.
   - **QC reviewer:** set it in *Settings → Authorization → Responsibilities → QC review*. It is empty by default, and the workflow stops at QC.
   - **Workbooks:** kept outside VAPS Central (owner decision, 6 Dec). Engineers mark a test done ("Workbook updated"); the team lead and QC tick "I confirm that I reviewed the workbook." before approving. There is no workbook permission to grant.
   - **Test accounts:** while `MAIL_PROVIDER` is unset, invitations are refused. Test mail mode is for local development only, never a deployed site. Until email is approved, create each test account with `node scripts/create-account.mjs <username> <employee-id>` and `npx wrangler d1 execute vaps-test-db --remote --file <printed path>` (AUTHENTICATION.md).
     - Each account gets a temporary password, shown once, which must be changed at first sign-in.
     - Delete the printed SQL file afterwards.

The OneDrive live test (ONEDRIVE-PILOT.md) needs some of the job flow first.
- **Quickest Sampling file:** attach a client request / scope document on the *Create job* form. It is routed to the Sampling folder.
- **G-sheet:** the test plan's Sampling file additionally needs preparation (with a Ready cylinder), the data sheet and the backup engineer's review.
- **Lab file:** additionally needs sampling report approval, the Phase 1 scope release and a test assignment.
- Allow about 30–45 minutes for the full path.

Settings and secrets entered in the dashboard **survive every deploy**: the build sets `keep_vars`. Leave `MAIL_PROVIDER` unset; email stays off until VAPS IT approves it (EMAIL-SETUP.md).

### Turnstile on sign-in (optional, before Cloudflare Access is removed)
1. In the Cloudflare dashboard open **Turnstile → Add widget**. Name: `Workflow VAPS sign-in`. Hostnames: the workers.dev address and `central.vapsgateway.com`. Widget mode: **Managed**. Pre-clearance: **No**.
2. Copy the **Site key** and the **Secret key**. In *Worker → Settings → Variables and Secrets* add `TURNSTILE_SITE_KEY` as **Text** and `TURNSTILE_SECRET_KEY` as **Secret**, then **Deploy**.
3. Check: the sign-in page shows "Verify you are human" above the button; sign-in works; *Forgot your password* step 1 shows it too.

Turnstile is on only while both values exist. To switch it off (for example if sign-in is refused with "The security check could not be verified"), delete either value and deploy: the forms work as before. A wrong secret blocks every sign-in, MA001's included, until it is fixed or removed.

### Staff address: central.vapsgateway.com
The domain `vapsgateway.com` is on this Cloudflare account. `central.vapsgateway.com` serves the same Worker as the workers.dev address. Follow this order, so the address is never reachable without Access:
1. **Access first.** In *Zero Trust → Access controls → Applications* create a **Self-hosted** application with the public hostname `central.vapsgateway.com` (subdomain `central`, domain `vapsgateway.com`), the existing policy **VAPS pilot testers** and a 24-hour session. The workers.dev Access application covers only the workers.dev addresses, not custom domains.
2. **Custom domain.** Go to *Workers & Pages → vaps-workflow-test → Domains → Add Domain*, choose `vapsgateway.com`, subdomain `central`, *Production*. Cloudflare creates the DNS record and the certificate.
   - Check: `curl -sI https://central.vapsgateway.com/` must answer `302` to a `cloudflareaccess.com` sign-in. If it answers `200`, remove the domain at once.
3. **Turnstile.** Add `central.vapsgateway.com` to the widget's hostnames. Without it the security check fails on that address.
4. **APP_ORIGIN** is a comma-separated list: `https://vaps-workflow-test.<account subdomain>.workers.dev,https://central.vapsgateway.com`.
   - Every entry is an allowed origin. The **first** one is used for links in emails.
   - Keep workers.dev first until the sign-in test on the new address passes. Then put `https://central.vapsgateway.com` first and **Deploy**; links in new emails then use the new address.

**Deploys keep the domain.** The build configuration lists no routes, so `wrangler deploy` neither adds nor removes custom domains set in the dashboard. Check *Domains* after the next deploy anyway.

**Removing Access** (only after the sign-in test passes and VAPS approves): delete the `central.vapsgateway.com` application, after the workers.dev address is off. Turnstile and the staff password sign-in stay. Then check, signed out: the sign-in page opens with the security check, `/api/workspace` answers `401`, and the workers.dev address does not open.

### Staff launch
`scripts/launch/launch.mjs` runs on a computer signed in to the VAPS Cloudflare account (`npx wrangler login`). Nobody has to be signed in to VAPS Central. Without `--apply` each command only shows what it would do.
1. `status`: every account, its address and where it stands.
2. `reset --apply <number>`: every active account with a work email returns to pending activation. Take a backup first. It refuses until the Administrator has signed in with the email address the account has now; when VAPS decides to skip that check, add `--administrator-untested yes`.
3. `send --apply <number>`: only after VAPS approves the list. The Worker sends the welcome message to everyone, then each personal activation link, within 5 minutes (`server/launch.ts`).
4. `status` again: "sent" for everyone. A link that was not sent goes again with another `send`, which leaves out working links and employees who already activated; the welcome message is never sent twice.

If the Administrator cannot receive the link, give the account another address (`UPDATE accounts SET email = …` with an `account.email_changed` audit row) and use "Forgot your password" on the sign-in page.

### OneDrive pilot settings (ONEDRIVE-PILOT.md, step 2)
Where that document says "Sites panel", use *Worker → Settings → Variables and Secrets*:

| Name | Type |
|---|---|
| `ONEDRIVE_CLIENT_ID`, `ONEDRIVE_TENANT_ID`, `ONEDRIVE_ACCOUNT` | Text |
| `ONEDRIVE_PARENT_URL`, `ONEDRIVE_TOKEN_KEY` | **Secret** |

## 3. Deploying updates
- **Deploy a change:** commit or merge it into `deploy/test` and push. Only one deploy runs at a time.
- **Bring in the builder's updates:** `git fetch origin`, merge the wanted branch into `deploy/test`, then push.
- **See which build is running:** `<address>/api/deployment`.
- **Roll back:** use *Workers & Pages → vaps-workflow-test → Deployments*, or `npx wrangler rollback`.
  - A rollback restores the **code only**. Database migrations only move forward.
  - They are additive, so older code keeps working with the newer tables.

## 4. Backups
- **Automatic, every night** (`server/backup.ts`, started by the Cron Trigger in `vite.config.ts` at 02:00 Oman time, and again at 03:00 only if the first run failed). It writes to the `Backups` folder next to the job folders, in the OneDrive that MA001 connected:

  | Folder | Holds | Kept |
  |---|---|---|
  | `Backups/daily/<yyyy-mm-dd>` | the database as SQL files, and `manifest.json` with every row count and checksum | 60 days |
  | `Backups/monthly/<yyyy-mm>` | the first backup of the month | 12 months |
  | `Backups/files` | every uploaded file, copied once under its file ID | not removed automatically |

  - A folder without `manifest.json` is an unfinished backup.
  - **Result:** *Settings → Sign-in accounts → Backups* (MA001) shows the last complete backup and any failure, and has **Back up now**. If both runs of a night fail, MA001 gets an email (when MA001's account has one and email is on).
  - **Needs:** OneDrive configured and connected (ONEDRIVE-PILOT.md). While it is disconnected no backup is made.
  - **Private:** the backups hold every record, password hashes and staff photos. Anyone who can open the parent folder in OneDrive can open them: check who it is shared with, and restrict `Backups` to the administrators.
  - **Not included:** sessions, password codes, sign-in counters and the OneDrive token. After a restore everyone signs in again and MA001 reconnects OneDrive. Settings and secrets of the Worker are not in the backup either.
  - **Restoring:** download `Backups/daily/<day>` and `Backups/files`, keeping the folders as they are. Then run `node scripts/backup/restore.mjs --remote --db <new empty db> --bucket <bucket> --in Backups/daily/<day>`.
  - **Restore test:** every 3 months, into a new empty database and bucket.
- **Before a deploy**, make a separate copy with the script below.
- **Database restore:** D1 Time Travel is always on and keeps **30 days** on Workers Paid.
  - Restore with `npx wrangler d1 time-travel restore vaps-test-db --timestamp=<unix seconds>`.
  - The restore overwrites the database in place and prints a bookmark that undoes it.
- **Database export:** `npx wrangler d1 export vaps-test-db --remote --output=vaps-test-db.sql`.
  - The file contains records. Keep it private and never commit it.
- **Files:** R2 has no Time Travel. `scripts/backup/backup.mjs` copies the database and every uploaded file into one folder, with a checked manifest. Run it from a computer signed in with `npx wrangler login`, or with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` set:
  ```bash
  node scripts/backup/backup.mjs --remote --db vaps-test-db --bucket vaps-test-files
  ```
  - **Restoring:** `scripts/backup/restore.mjs` writes only into a new, **empty** D1 database (create one with `npx wrangler d1 create <name>`) and a bucket. It then checks the row counts and every file.
  - **Status:** the drill passes locally, for both kinds of backup. It has not yet been run into a new Cloudflare database.
- **Custom domain:** staff use `central.vapsgateway.com` (see *Staff address* above). An address on `visionaps.com` is postponed. That zone stays at GoDaddy with the Microsoft 365 email records, so it would need Cloudflare for SaaS on `vapsgateway.com` and a CNAME record at GoDaddy.
