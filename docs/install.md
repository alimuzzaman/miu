# Installing Miu

```sh
curl -fsSL https://raw.githubusercontent.com/akashmdiu/miu/main/install.sh | sudo bash -s -- --domain miu.example.com
```

Read [install.sh](../install.sh) before you run it. It changes the server as root, so check what it does first.

## What you need

- A server running Ubuntu 24.04, x86_64 or arm64, with 4 GB of memory and 20 GB of free disk. Use a machine of its own, or one that runs nothing you would mind an AI agent being near. The agent is locked down, but it does have a shell.
- For `--domain`, a DNS name that points at the server, with ports 80 and 443 free. Caddy gets the certificate from Let's Encrypt.
- A Claude (Pro or Max) or ChatGPT (Plus or Pro) subscription, or an API key, for the agent.
- Admin rights on the GitHub account or organization that owns the repositories, to install Miu's App.

## Options

| Option | What it does |
|---|---|
| `--domain NAME` | Serves Miu at `https://NAME` through Caddy, and turns sign-in on from the first request. |
| `--ref REF` | Installs this branch or tag of Miu. The default is `main`. |
| `--repo URL` | Gets Miu from a fork. |
| `--no-agent-user` | Runs the agent as Miu's own account. Only do this for a test machine. |

## What it changes on the server

| Piece | Where |
|---|---|
| Account `miu` | Runs the dashboard and rexenv, and holds every secret. It has no sudo and is not in the `docker` group. |
| Account `miu-agent` | Runs the AI agent. It cannot read anything that belongs to `miu`. |
| Account `miu-checks` | Runs the pull request's own code: its tests, its builds and the scripts its installs run. No login, home `/var/lib/miu-checks`. |
| rexenv, headless | The `rexenv` apt package, plus `rexenv-headless.service` running as `miu`. Its edge listens on `127.0.0.1:8180` and `127.0.0.1:8543`, so ports 80 and 443 stay free. |
| Node, `claude`, `codex`, Chromium | `/opt/miu`, owned by root. Neither account can change them. |
| Miu | `/srv/miu-releases/<commit>`, one folder per deployed commit, owned by root. `/srv/miu` is a symlink to the current one. It runs as the `miu.service` unit on `127.0.0.1:4747`. |
| Miu's data | `/srv/miu-data`: `runs/`, `.cache/` and `.agent-codex/`, owned by `miu`. Miu names them by these paths (`MIU_RUNS`, `QA_CACHE_DIR`). Each release links them too, so `/srv/miu/runs` still finds them. |
| Profiles | `/etc/miu/profiles` |
| Settings and sign-ins | `/home/miu/.config/miu`. Tokens are stored in `keys.enc.json`, encrypted with AES-256-GCM. |
| Secrets key | `/etc/credstore.encrypted/miu-secrets-key`, sealed with the machine's own key. systemd decrypts it for `miu.service` only. |
| Agent helpers | The scripts in `/usr/local/lib/miu`, the sudoers rule in `/etc/sudoers.d/miu`, and the AppArmor profile in `/etc/apparmor.d/miu-codex-bwrap`. For `miu-checks`: `/usr/local/lib/miu-checks`, `/etc/sudoers.d/miu-checks` and `/etc/apparmor.d/miu-checks-bwrap`. |
| Packages | git, PHP 8.3 CLI with common extensions, composer, gh, acl, xvfb. With `--domain`, Caddy too. |

### How the agent is kept apart

`miu` starts the agent's CLI through `sudo -u miu-agent /usr/local/lib/miu/agent-exec`. That is the only command `miu` may run as `miu-agent`. The agent can run two commands as `miu`, and nothing else: rexenv's MCP server and the QA-site reset. The MCP server goes through Miu's guard, which refuses any site except the run's own. Each run folder gets an ACL so the agent can write its results there.

Codex runs commands inside bwrap. Ubuntu 24.04 lets a program create the user namespace that bwrap needs only if the program has an AppArmor profile. The installer adds a profile for the bwrap that ships with Codex, and for nothing else.

### How a pull request's own code is kept apart

A repository's tests, builds and install scripts are code from the pull request. `miu` starts them through `sudo -u miu-checks /usr/local/lib/miu/check-exec` ([bin/miu-check-exec](../bin/miu-check-exec)), the only command it may run as that account. The launcher puts each one in a bwrap sandbox that shows it the system's programs, its own copy of the checkout, and the copies of the checkouts beside it, read-only. `/home`, `/etc/miu`, Miu's data and other pull requests are not there. It has the network, so it can reach what listens on this server as any account can.

- **Nothing of Miu's is theirs to write.** Miu copies a checkout's committed files into a box under `/var/lib/miu-checks/boxes`, one for each checkout folder. After an install or a runtime build it copies `vendor/`, `node_modules/` or `assets/` back, without setuid bits, special files, `.git` folders, or links that lead out of the checkout.
- **A box belongs to one pull request or to the base branch.** It is emptied when another pull request takes its place. Its dependencies and its npm and Composer downloads then start as a copy of the base branch's, and no copy goes from a pull request to anything else.
- **The environment is a short list**: paths, the user's name, the language. A profile can add names with `check_env`. The GitHub token for private Composer packages goes to a download-only step that runs no code of the pull request.
- **It ends with the run.** Miu keeps a pipe to the launcher open. When it closes, at the time limit, on Stop or because the run died, every process in the sandbox is killed.

`install.sh` runs [bin/miu-checks-setup](../bin/miu-checks-setup) for this. On a server installed before, read that script and run it yourself as root, once for each release that changes the launcher. It is safe to run again:

```sh
sudo /srv/miu-releases/<commit>/bin/miu-checks-setup
```

`miu-release deploy` builds the release first and refuses to switch to it until the account and that release's launcher work.

The plugin on the QA sites is the pull request's code too, and it still runs as `miu`, in rexenv.

## CI workflows through Sandbox

Optional. A profile's fast check can run a GitHub Actions workflow ([profiles.md](profiles.md#a-ci-workflow-as-a-fast-check)) on this server, using Sandbox. Set Sandbox up on the server first, with `sb remote provision` from your own machine, and install [act](https://github.com/nektos/act) on it. Then name the account that owns Sandbox:

```sh
sudo bash install.sh --sandbox-user ubuntu
```

`miu` stays out of the `docker` group. The installer adds one sudo rule, `/etc/sudoers.d/miu-sandbox-ci`, that lets `miu` run the worker as that account and nothing else: `/usr/local/lib/miu/sandbox-ci` and the per-release copies in `/usr/local/lib/miu/versions/<commit>/sandbox-ci`, all root's. A copy stays as long as its release (the last 3, and any still in use), so a fix to the worker reaches every run once the older releases are gone. The script gets the commit as a tar on stdin, runs it in a temporary folder and removes the folder afterwards. It expects Sandbox at `~/sandbox/sb-src/sb`.

Workflow steps run the pull request's code in Docker containers on this server, without the Docker socket. Each job runs as `runner` (uid 1001), as on GitHub, in `catthehacker/ubuntu:runner-22.04` (`sb ci run --as-runner`), so the Sandbox account must be uid 1001: with another uid every CI job is reported as not run. Run `sudo bash install.sh` again after an update to pull that image. A pull request from the repository runs its own workflows, as on GitHub, so anyone who can push a branch there can run code here. Give a workflow only the CI secrets you would give that code: the `ci_secrets` in the Sandbox account's `sandbox.local.yml`. A pull request's workflow may name only the secrets its base branch's workflows already name. A workflow that needs a secret with no entry there is reported as not run, also when it has a fallback (`${{ secrets.X || github.token }}`). Miu adds one secret itself: a read-only GitHub App token for the repositories the run reaches, as `GITHUB_TOKEN` and the secrets used beside `github.token` ([profiles.md](profiles.md#choosing-the-workflows-pr_ci)). It reaches the script on stdin, before the tar, and Sandbox on a pipe (`sb ci run --secrets-stdin`, which needs a Sandbox that has it).

### The CI network

A job runs on its own Docker network, `miu-ci` (bridge `miu-ci0`, `10.213.0.0/24`), not on the server's. `bin/miu-ci-net` makes it, and the firewall rules that hold it in: nothing from it reaches the server itself (SSH, nginx, tailnet names, anything on loopback), a private, shared or link-local address (other stacks' networks and the ports they publish, tailnet peers, cloud metadata), or another job. The internet stays open, so package installs and GitHub work. The rules are in `mangle PREROUTING` (`MIU-CI-PRE-A` or `-B`), which drops such traffic before any filter chain, so what Tailscale, ufw or Docker put ahead in `INPUT` or `FORWARD` cannot let it through, and again in `INPUT` and `DOCKER-USER` (`MIU-CI-IN-*`, `MIU-CI-FWD-*`), which reject it so a job fails at once. `miu-release` installs it as `miu-ci-net.service`, which runs again whenever Docker starts and is reloaded on a deploy; each chain is swapped in whole, so the rules are never missing. The worker runs a job only while that unit's stamp (`/run/miu-ci-net/ok`) names the network Docker has; otherwise the job is reported as not run. Stopping the unit (Docker stopping) takes only the stamp; `/usr/local/lib/miu/ci-net down` takes the rules too. Check it with `systemctl status miu-ci-net` and `sudo iptables -t mangle -S PREROUTING`. act's cache server is off for these jobs (`actions/cache` and `setup-node`'s `cache:` find nothing), since it would listen on the server.

A job with `services:` (or one it needs) is the exception: act 0.2.x makes a network of its own for it and ignores the one it is given, and the job reaches its services on `localhost`, so it still runs on the server's network. Its report says so.

### Which CI secrets each repository may use

The Sandbox account (its agents and Sandbox jobs) can read run outputs without broader sudo: the installer adds `/etc/sudoers.d/miu-run-read`, which lets it run `/usr/local/lib/miu/run-read` as `miu` and nothing else. `sudo -u miu /usr/local/lib/miu/run-read ls <run>` lists a run's files with their sizes, one JSON object a line; `sudo -u miu /usr/local/lib/miu/run-read cat <run> <path>` prints one. It only reads. A run is a folder right under `/srv/miu-data/runs`, and a path counts only if it stays inside the run once every symbolic link is resolved. It refuses dotfiles and dot-folders (`.stacks`, `.ci`), `env/`, `private/` (a live run's Hub sessions), `*.totp`, any name with `key`, `token` or `secret` in it, anything that is not a regular file, a file with more than one link, and files over 50 MB. Captured evidence (`evidence/*.http`, HAR files, transcripts) is served as written, so whatever a run's scrubbing left in it can be read. Each release installs its own copy, like the CI worker.

The CI script also checks root's own list, `/etc/miu/ci-secret-names`. A workflow may name a `ci_secrets` entry only when that list gives it to the pull request's repository and the base branch's job already names it. One line per repository, `#` for comments; repository names match in any case:

```text
# owner/name NAME,NAME
acme/plugin SLACK_WEBHOOK
acme/plugin-pro SLACK_WEBHOOK,LICENSE_KEY
```

The installer makes the file empty (owned by root, mode `644`) when there is none, and never changes one that exists. Edit it as root; the next run reads it, with no restart. Until a name is listed, a workflow that names it is reported as not run. A file that is missing, a symbolic link, not owned by `root:root`, or writable by group or others gives no repository any name. Names Miu fills itself (`GITHUB_TOKEN` and the secrets used beside `github.token`) need no line.

The list is the limit, not the repository check. The CI script runs as the Sandbox account through `miu`'s sudo rule, and `miu` also runs pull request code in fast checks, so a pull request's code could call the script and name another repository. Every name on the list is one that any pull request Miu tests here could read. List only what you would give all of them.

The CI script never sees a listed secret's value, so it cannot take that value out of what the job writes. Miu shows text a job wrote only when no credential that still works reached it. A run that needed a repository token (a private checkout, Composer or npm package, or a workflow that uses `github.token` or `secrets.GITHUB_TOKEN` anywhere) gets one and counts as having it, since Sandbox hands every token value to act. When the run ends, and before anything of it is shown, Miu revokes that token and waits for GitHub to confirm it (`DELETE /installation/token` gives 204, or a call with the token then gives 401); the record keeps `revoked` and the time. Its outcomes, exit codes and test counts are shown at once. Its text, with the token masked, is shown five minutes after the confirmation, the lifetime GitHub gives a repository archive link the token could have asked for. A repository that uses Git LFS (`filter=lfs` in a `.gitattributes`) can hand out object links that last an hour, so a run that reads one waits 62 minutes instead. A token or `jwt` in the query of a GitHub URL is masked, and so are the signing values of object-store links on any host (`X-Amz-Signature`, `X-Amz-Credential`, `X-Amz-Security-Token`, `X-Goog-Signature`, `Signature`, `Key-Pair-Id`, `Expires`, `sig`, `se`, `sp`, `sv`). A run with a token has the server's CI to itself from just before its token is made until the revocation is confirmed: the CI script holds `/usr/local/lib/miu/ci.lock` (made by `miu-release`) for its whole life, so a dashboard restart does not free it. Other runs wait up to 20 minutes, then do not run and say to try again later. Each token also leaves a mark in `$MIU_RUNS/.ci-token` on disk (on xspeed-dev, `/srv/miu-data/runs/.ci-token`): it is written before the token is made, set to GitHub's expiry plus two minutes once the token exists, and to the confirmation plus the wait above once it is revoked. The text of any run that overlaps a live mark is held until that time, also after a restart. A folder Miu cannot read, or a mark set more than two hours ahead, holds the text for good. After an upgrade, Miu starts no CI run until the runs and QA runs of the previous release have ended; until then a CI run does not run and says to try again later, and a run taken up from before the upgrade counts as one whose text is never shown. When act writes its own error for a job container it could not stop or remove (`Error while stop job container`), every step of that job passed and no job failed, a nonzero exit is a runner error (cleanup) with its exit code: not a pass, and not the pull request's failure. Without that line a nonzero exit is a failure. A comment written while a run's text is held says until when, and Miu edits the text in once that time comes. For `context/fast-checks.md`, the QA run keeps the text in `$MIU_RUNS/.ci-token/fast-held`, and the dashboard writes it into the file once that time comes, also after the QA run ended. act's cache server is off for every job; `actions/cache` and `setup-node`'s cache then warn and go on without a cache. The text of these runs is never shown: one that may get a listed secret; one whose revocation failed or was not confirmed; one Miu took up after a restart, which never had the token to revoke; and any run while the Sandbox account has credentials of its own that act, Docker or gh could hand a job. Those credentials are `~/.actrc`, `~/.config/act/actrc` or `/etc/xdg/act/actrc`, a `~/.docker/config.json` with `auths`, `credsStore` or `credHelpers`, or a gh login. The CI script checks for them at every start. Such a run is shown by its status, its jobs' outcomes and exit codes and its test counts (with test files that failed to load) at most, and a fixed reason when it does not run: in the result comment, on the dashboard, in its log and in `context/fast-checks.md`. No text the job or Sandbox wrote is shown for it. A CI record from an older release counts as such a run until it runs again. Fast-check files and comments written before then are not rewritten: while the list is empty, no run can get one of Sandbox's own secrets. On a server whose list ever held a name, check those older files and comments by hand.

One exception on xspeed-dev, checked on 2026-11-30: the CI script ran there from 2026-11-10 06:11 UTC, and the list was made at 2026-11-17 19:14 UTC. A run in between could have named any of Sandbox's own CI secrets. What is known of that week:

- QA runs kept from 2026-11-15 07:16 UTC on: 102 started before the list was made, and 47 of them wrote `context/fast-checks.md`. Each ran three fast checks, and its own `context/profile.json` shows none was a `sandbox_ci` check (all were `cmd` checks, which Sandbox does not run). So none of those files holds anything from a Sandbox CI run. The runs were listed from the dashboard's `/api/runs` and each profile read with `run-read`, without opening any fast-check file or log.
- QA runs from 2026-11-10 to 2026-11-14 were pruned and are not checked. They most likely had no `sandbox_ci` check either: no kept run from 2026-11-15 on had one, and today's profiles have none. Miu's own history cannot say, since profiles live only on the server.
- The dashboard's CI tab ran pull request CI from 2026-11-15. Its records from before the list have no secrets class, so they show counts and a placeholder log only (above).
- Result comments got a CI section on 2026-11-18, after the list.

#### Known limits

- Miu makes a token that can only read the repositories the pull request's author can already read. A leaked token gives that author nothing new.
- A worker killed before it confirms the revocation leaves a mark that lasts only until GitHub's expiry plus two minutes. A download link the job asked for near that expiry can outlive the mark.
- The LFS check reads only the root `.gitattributes` of each repository the token reads, on its default branch. LFS set in a subfolder or only on another branch is not detected, and the 5-minute hold applies.
- After a deploy, the dashboard waits only for the CI processes it saw when it started. An old QA run can start a worker after that.
- Holds use the wall clock. A clock that jumps forward can make a hold shorter.
- Processes the worker starts on the host inherit the CI lock. If a revocation cannot be confirmed, later runs are held back only by the mark, not by the lock.

### A repository the App may not read: a deploy key

A private dependency (a Composer or npm package on GitHub) that the App is not installed on can be read with a read-only deploy key instead. The installer makes a system account for this, `miu-mirror`, with no login shell. It holds nothing but the deploy keys and its mirrors, in `/var/lib/miu-mirror`. Sandbox's account never touches a key.

1. Add the key on GitHub as the repository's deploy key, without write access.
2. Put the private half in `/var/lib/miu-mirror/keys/`, owned by `miu-mirror`, mode `600`.
3. List it in `/etc/miu/ci-mirrors`, a file owned by root, mode `644`. Each line holds the repository, the key's path and its fingerprint (`ssh-keygen -lf <key> -E sha256`):

   ```text
   acme/licensing /var/lib/miu-mirror/keys/licensing SHA256:...
   ```

4. Run the installer again. It writes one sudo rule for each listed repository, `/etc/sudoers.d/miu-ci-mirror`: `miu` may run `/usr/local/lib/miu/ci-mirror <that repository>` as `miu-mirror`, with exactly that argument.

For a job that needs a listed repository, other than through `actions/checkout`, Miu runs that script. It checks four things: the list is root's, the key is the account's own at mode 600, its fingerprint matches the list, and GitHub's host key matches `/usr/local/lib/miu/github-known-hosts`. It then fetches the repository into the account's mirror and hands Miu a git bundle, so it takes no path from Miu. Miu puts a bare copy of the bundle in the job's tar at `.miu-ci/mirrors`, with no key and no remote. The CI script gives the job git config (`GIT_CONFIG_*`, through its `.env`) that reads that copy for the repository's `git@github.com:`, `ssh://` and `https://` URLs.

Composer first tries the package's zip from GitHub's API, which the key cannot open, and does not fall back to git after that. So the job's copy of `composer.lock` loses the `dist` of each listed package. `composer.json` and the lock's content hash stay as they are.

When the fetch fails, the job reads the last copy, up to a day old, and the top of its log says how old it is. A run that then needs no repository token but whose workflow names one (`${{ secrets.X || github.token }}`) gets an App token that reads only the pull request's repository's metadata. Composer sends that token with every download, public ones too.

## After the installer

1. **Owner account.** Open the address and go to `/auth/setup`. Enter the setup code the installer printed. You can also read it with `sudo cat /home/miu/.config/miu/setup-code`.
2. **GitHub App.** Open **GitHub** at the bottom of the sidebar and press **Create the App on GitHub**. GitHub asks for the App's name. Names must be unique across GitHub, so add a word if the one offered is taken. Then install the App on the account or organization that owns your plugins, and choose the repositories. The App can write comments, labels and statuses, and read code. It cannot push, merge or approve.
3. **Repositories.** On the same page, press **Make a profile** for each plugin. Miu reads the repository and writes a first profile. Tune it later ([profiles.md](profiles.md)).
4. **AI.** Go to **Settings → AI & agents** and press **Sign in with Claude** or **Sign in with ChatGPT**, or paste an API key.
5. **Sign-in for the team.** On the GitHub page, add the App's client secret so people can sign in with GitHub. Then invite them under **Settings → Members**.
6. **Optional.** Set `CLOUDINARY_URL` under Settings so screenshots show inside the comment. To post the full report to agent-notes, set `AGENT_NOTES_TOKEN` and `AGENT_NOTES_MCP_URL` in `/home/miu/.config/miu/env`.

Auto-test is on from the start, for pull requests opened or pushed after the install. Pull requests that already existed wait until you press **Test** on them.

The Pull requests page has the queue's switches. **Auto** tests new pull requests and new commits on their own, one at a time. **Manual** still lines them up, but they wait ("Waiting for you") until a person starts them. A `/miu` comment or a request label from the team lines its pull request up too, and it waits for a person like the rest. Removing one from the line keeps it out until its next commit, even with the label still on. Miu answers a `/miu` comment that waits this way once, with a link to the dashboard (when Miu has an https address), even with posting to GitHub off: it says the test waits, it is not a report. Automatic fixes also wait in manual mode and while paused. Switching back to auto starts what waited, one at a time; the dashboard asks first. To start some, tick them and press **Start now**, or press **Start** or **Test** on a row. They go first in the line, in either mode. **Pause** starts nothing new, tests or CI, until **Resume**; what is running goes on. The ⋯ menu on a queued row can **Hold** it (it keeps its place and does not start) and **Release** it. A running test cannot be paused safely, because its sites, sign-ins and the agent's session keep going: **Stop** cancels it, and **Test again** runs it anew. The mode and the pause survive a restart. Auto and manual are for admins, as auto-test was. Members can pause, resume, hold and start; viewers can only read.

Miu skips automatic tests while a human approval label such as `Tested & Ready For Merge` is present, even after a push or a merge from the base branch. It checks again before starting a queued test. To retest an approved pull request, ask for a test explicitly. An approval on an older commit still needs human review before merging.

A run a person picked from the queue (**Start**, **Start now** or `miu-queue start`) posts nothing by itself, in either mode and whatever its verdict. When the work on the pull request is done, post its result with `miu-queue post <run-name>`, or `miu-queue post owner/repo#12` for its newest run. It posts to every pull request of a paired run, sets the labels, and writes `posted.json` in the run's folder. It refuses when a pull request's head moved since the run or a newer run tested it, unless you add `--force`. Posting a run twice only prints where it went the first time. When only part of a pair went out, posting again sends only what is missing, with `--force` too.

A run that crashed keeps its lane, its pull requests and the Hub until its agent has ended and the dashboard has cleaned up after it, 15 minutes at most. After that only its lane stays taken, and only while a process that is surely the run's still works. The dashboard's log says what it waits for. Clean-up ends no process it cannot tell is the run's, and deletes only the scratch sites the run recorded; its log lists the rest.

A test that a reboot ended goes back in the line, twice at most. If the saved queue (`runs/.queue.json`) cannot be read, Miu keeps it as `runs/.queue.json.bad-…` and starts nothing from the line until a person has looked at that file and moved it away.

Known gaps:

- Labels: a person's label change during a run that then crashes can be lost when the old labels are put back.
- A full disk: a crashed run's clean-up can start over or wait out its 15 minutes, because what it did cannot be saved.
- Posting: a push in the seconds between the last look at a pull request's head and the comment is not seen.
- A pair: a crash between a comment and saving `posted.json` leaves that comment unrecorded, so posting again updates it.
- Two runs that renew the ChatGPT sign-in in the same moment can still leave the older one.
- Ending a process: between the last look at who it is and the signal, the system could in theory give its number to another one. Node has no stable handle on a process.

One test runs at a time. `miu-queue parallel 2` lets a second one run beside it (`parallel 1` goes back; a test already going finishes). The second has its own worktrees and its own QA sites (`qa-pr-2.rex`, `qa-dev-2.rex`). The queue skips over, and keeps in place, an entry that cannot run beside the current test:

- it shares a pull request with that test, its own or one of its pair;
- both tests use the Hub stacks, because every Hub test compares with the same base stack.

A second test also waits until the server has 5 GB of memory free. Both tests use the same AI plan, so its limit is reached sooner. Both also share PHP and Redis: a test that empties the whole Redis server, or changes PHP for every site, can disturb the other.

CI starts only on request. Comment `/miu ci` on an open pull request, use **Run CI**, or use the terminal command below.

The same controls work from a terminal on the server, as Miu's account and with no network port: `sudo -u miu /opt/miu/node/bin/node /srv/miu/bin/miu-queue status` (also `auto`, `manual`, `pause`, `resume`, `parallel 2`, `start owner/repo#12 ...`, `hold`, `release`, `unqueue`, `ci owner/repo#12 --again`, `stop <run>`, `post <run>`). The dashboard's API has them too, behind sign-in: `GET /api/queue`, `POST /api/queue/control` `{ "mode": "manual" }` (admins) or `{ "paused": true }`, `POST /api/queue/start` `{ "prs": [{ "repo": "owner/repo", "pr": 12 }] }`, `POST /api/queue/hold` `{ "repo", "pr", "held" }`, `POST /api/ci/run` `{ "repo", "pr" }`, `GET /api/ci?repo=&pr=`. Posting to GitHub starts off: reports show only on the dashboard until you turn on posting under Settings. Read a few reports first, then turn it on.

The Pull requests page and `miu-queue status` count each queued test once. **Held** means someone held the entry. **Excluded** means the queue's rules check blocks it, including when the pull request has yet to load. **Waiting** covers other blocks, such as manual mode, a queue pause, a stack or an AI account. **Eligible** entries can be considered when a test slot opens. Miu still checks the pull request and its test setup before starting. CI has its own counts.

## Updating

Run the installer again. It fetches Miu, reinstalls the dependencies and the CLIs, and restarts the service. It does not touch runs, settings, profiles or sign-ins.

To deploy only Miu itself, use `bin/miu-release`, which the installer puts in `/usr/local/lib/miu`:

```sh
sudo /usr/local/lib/miu/miu-release deploy main      # or a branch, a tag or a full commit sha
sudo /usr/local/lib/miu/miu-release rollback         # back to the release before
sudo /usr/local/lib/miu/miu-release status
```

A deploy builds the commit in a folder of its own first: its files, `npm ci`, and a check that every module and import the dashboard, a run, a fix and `miu-queue` load is there. A commit that fails the build or the check never goes live. If the commit's `bin/miu-release` differs from `/usr/local/lib/miu/miu-release`, the deploy installs the commit's copy there and that copy does the rest, so a release that adds a deploy step (such as the CI network) gets it on its first deploy. A `miu-release` older than this cannot do that: update it once with `sudo install -o root -g root -m 0755 /srv/miu-releases/<commit>/bin/miu-release /usr/local/lib/miu/miu-release` and run `sudo /usr/local/lib/miu/miu-release worker`, or run the installer again. Then it switches `/srv/miu` to the new folder with one rename, installs the release's CI worker in `/usr/local/lib/miu/versions/<commit>`, and restarts `miu.service`. Each release calls its own copy of the worker, so a run keeps the worker it started with; `/usr/local/lib/miu/sandbox-ci` is a symlink to the newest one. The sudo rule names both paths. If the dashboard does not answer within 30 seconds, it switches back and restarts the old release.

Before switching, `deploy` compares the current and target releases with their Git archives. It reports changed or missing shipped files and unexpected paths. It checks the links to shared data and skips the contents of shared data and `node_modules`. Save and review any local changes before trying again. The target must be the current commit or one that descends from it. A `rollback` can switch to the previously active release even when the current release has local changes. It checks the rollback target against Git when its revision is known. On the first upgrade to a deploy tool with these checks, an older installed copy hands off to the new one after building. Before the first upgrade, install the reviewed tool directly from the Git commit and compare its checksum on the server. The dashboard check accepts HTTP 200 or an authentication challenge (401).

You do not need to wait for tests to finish before you deploy:

- The unit stops only the dashboard's own process on a restart (`KillMode=process`).
- A QA run or a fix runs from the release folder it started in, to its end. The new dashboard shows it as running, as before.
- A CI job writes its output to files. The new dashboard waits for it, still within the job's time limit, and records its result. After a reboot, a CI job that was running is run again.
- New tests and CI jobs use the new release.

To see which release a live run uses, read its working folder: `sudo readlink /proc/$(pgrep -f 'bin/qa-run ' | head -1)/cwd` prints `/srv/miu-releases/<commit>`.

The last 3 releases are kept, and so is any release a process still runs from. Changes to the unit, the sudo rules or the system packages still need the installer.

The first deploy on a server installed before releases existed stops the service and moves `runs/`, `.cache/` and `.agent-codex/` from the old `/srv/miu` folder to `/srv/miu-data`. It keeps that folder as a release, so `rollback` goes back to it. This one deploy refuses to run while a test is going, and with `--no-restart` (as the installer runs it) it leaves the service stopped until the installer starts it.

## Checking it works

```sh
systemctl is-active rexenv-headless miu
sudo -u miu XDG_RUNTIME_DIR=/run/user/$(id -u miu) rex status
journalctl -u miu -n 50
```

## Removing it

```sh
sudo systemctl disable --now miu rexenv-headless
sudo rm -rf /srv/miu /srv/miu-releases /srv/miu-data /opt/miu /etc/miu /usr/local/lib/miu /etc/sudoers.d/miu /etc/sudoers.d/miu-sandbox-ci /etc/sudoers.d/miu-run-read /etc/apparmor.d/miu-codex-bwrap \
  /usr/local/lib/miu-checks /etc/sudoers.d/miu-checks /etc/apparmor.d/miu-checks-bwrap \
  /etc/systemd/system/miu.service /etc/credstore.encrypted/miu-secrets-key /etc/caddy/conf.d/miu
sudo userdel -r miu-checks; sudo userdel -r miu-agent; sudo userdel -r miu
sudo apt-get remove rexenv
```

## MCP settings

Under **Settings → AI & agents → MCP settings**, Miu lists RexEnv as a
managed tool for QA sites. Install and authorize Gmail through `/plugins` in
interactive Codex using Miu's Codex account. **Test Gmail connection** reuses
that authorization to check the Inbox label. The dashboard reports the result
without returning label data or starting a QA run. Automated QA agents keep
their own MCP settings.

### Which result is published

Each finished run counts its result twice: by today's rules, and by the new ones
(`lib/nextresult.mjs`: OK, OK with open problems, NOT OK, with the numbers).
Today's is published. The new one is counted once today's is out and the labels
are done, and goes in the run's log and in
`runs/.results/<run>/nextresult.json`, one per pull request. The agent's account
cannot write there. Set `MIU_PUBLISH_RESULT=new` on the Miu service to publish
the new one; remove it to go back. A run reads it when it starts. With `new`, an
OK with open problems gets a yellow heading and its headline in the comment and
the report, and the labels, commit status and Slack words of an OK.

`suites.json`, beside it, keeps for each of the repo's own suites, on the pull
request and on dev, the commit, whether it finished, its exit code, and each
failed test's name and error. In the new result a failure is dev's only when the
same test fails there with the same error, numbers, dates and times included,
and the suite ended with the same exit code and nothing after its summary
(`lib/suites.mjs`). In a paired run the suites count for both pull requests, under their repo's name.

### Checks before a test starts

Two things stopped tests that had already begun: a Hub test stack that was not
at the pull request's commit, and the AI plan's usage limit. Miu looks at both
before it starts a test, and again once the test has claimed its place
(`lib/preflight.mjs`).

- **Stack not ready:** the pull request keeps its place, with the reason on the
  Pull requests page and in `miu-queue status`, and the others go on. Miu asks
  for its stack (two at a time for pull requests it queued itself) and looks
  again after 2, 4, 8, 16, 30, 30 and 30 minutes. Then it needs a person: start
  it to try again. A new push starts the count again. A pull request that
  changes only docs needs no stack. A stack that cannot be asked for holds up
  its own pull request only.
- **Usage limit:** what would run on that AI account waits until the time the
  AI service gave, and requests for the other one go on. The account is the one
  of the request's own model: the model picked for a start by hand, else the one
  in Settings. Without a time, Miu tries again after 1, 2, 4 and 8 hours, then
  waits for a person. Signing in with another account ends the wait; so does
  pausing and resuming the queue. A run that finds the limit after it began goes
  to the back of the line and waits there. One started by hand stops too.

A request leaves the line for good once its run has its place and these checks
have passed (`claimed` in the run's `qa-run.json`). A run that dies before that
puts it back; one a person stopped does not. After three such starts the request
stays in the line and needs a person, with the last error beside it. It asks for
no stack and the others go on. Starting or releasing it tries again, three times
more, and so does a new push.

A check that fails or takes over 20 seconds is logged and the test starts.
**Settings → Check that a test can finish before it starts** turns the checks
off (`preflight` in `runs/.config.json`). Turn them off to test on stacks you
made by hand while test stacks are off in Settings.

### Optional QA license activation

Set `MIU_QA_LICENSE_OTP=1` on the Miu service, and name a licence provider in
`project.json` (docs/providers.md), to let a QA run request a licensed reset
for either warm WordPress site. The rest of this section is the xSpeed
provider (xspeed-dev-setup `miu/provider/xspeed`). An ordinary reset keeps the
site unlicensed. Use `qasite reset pr licensed` or
`qa_site_reset {"site":"pr","license":"licensed"}` for the licensed combo.
Report-only runs and runs without Pro skip this step. Activation requires
verified team-branch commits for the PR and its partners. Failure is recorded
as a coverage gap. The rest of testing continues.

For a direct CLI run that publishes a result without using labels, pass
`--no-labels --github-app <app-slug>` to `bin/qa-run`. Use a fresh run
directory and the same service account, environment file, and encrypted systemd
credential as `miu.service`. The slug is the App name in its GitHub URL,
without `[bot]`. Miu verifies it with GitHub and stops if the App cannot
access the repository. The App posts a separate result to each PR in the run.
On the same head, it edits its existing comment. This mode never reads or
changes labels. The normal license checks apply. Run this command without `--dry-run` or
`--manual-queue-start`.

Install a trusted executable at `/usr/local/lib/miu/qa-license`. Miu requires
the executable and its parent directories to be root-owned and neither
group- nor world-writable. The helper receives one JSON request on stdin:

- `{action: "start", target: {id, domain, side, url}}` begins activation. Return
  `{status: "active"}` if the site has a verified license. If the licensing
  service sends mail, return `{status: "otp_required", reference, recipient}`.
  The reference binds the helper's submit call to its own activation attempt.
- `{action: "submit", target, reference, otp}` completes that same attempt.
  Return `{status: "active"}` only after verifying the site's license.

The helper must bind attempts to the named QA site. For xSpeed, the setup repo
uses Sandbox secrets to deliver the approved product-specific key to the
activation worker. WordPress stores that key in the QA site's database.
The provider polls the authorized Gmail plugin for up to 30 seconds. It requires
the xSpeed Cache Pro verification subject, the WPDeveloper sender, the
configured recipient, and one fresh code naming the exact site URL in the
body. Miu passes the code to the helper on stdin and records status only.
The QA site's network guard still applies.

## Hold Miu while you work on the server

```sh
echo "RexEnv is being updated" | sudo tee /var/lib/miu-hold   # nothing starts
sudo rm /var/lib/miu-hold                                     # Miu goes on
```

While the file is there, no test or fix starts: not from the line, not by a
person, not from a terminal. The dashboard deletes no RexEnv site either. What
runs goes on. `miu-queue status` and the
dashboard show its first line. The queue's own pause is a person's and stays as
it is.
