# Providers

Some parts of testing belong to one product, not to Miu: a test stack per pull
request on the product's own servers, and a QA licence for its add-on. A
product brings them as a **provider**. Miu calls the provider at fixed points
and knows nothing else about it.

There are two kinds:

- a **stack provider** makes and follows a test stack per pull request, and
  prepares the stacks a run tests on;
- a **license provider** activates a QA licence on the two QA sites for a run
  and removes it afterwards.

With no provider, Miu makes no test stacks and activates no licence. A run's
end still removes its `private/` folder and any half-captured evidence.

## Choosing a provider

`project.json` names the providers:

```json
{
  "providers": { "stack": "xspeed", "license": "xspeed" }
}
```

A name is 1 to 40 lowercase letters, digits and dashes. One provider folder can
serve both kinds.

## Installing a provider

A provider is a folder, `/usr/local/lib/miu/providers/<name>`, or a symlink to
one. Its `index.mjs` exports `stack`, `license` or both.

Only root may change it. Miu loads a provider only when the real folder, every
folder above it, and every file and folder inside it are root's and writable by
no group or other, with no symlinks inside. `project.json` belongs to Miu's
account, so a name there can only choose among installed providers. It can
never bring code.

Each Miu process loads a provider once, when it starts. Restart `miu.service`
after you install a new one. Running tests keep the code they loaded.

A provider Miu cannot load (a bad name, a missing or untrusted folder, a
module that fails, a missing hook) counts as none, and Miu says why in its log.
If a Hub profile asks for test stacks (`"stack": {"kind": "full"}`) and no
stack provider is loaded, the run waits with a blocking note. It does not fall
back to Hubs on the QA machine.

### A privileged worker

A stack provider that must act as another account (for example, the account
that owns Sandbox) installs its worker and points `/usr/local/lib/miu/pr-stack`
to it. That path is the one Miu's sudo rule names (`install.sh
--sandbox-user`). The provider also adds the symlink
`/usr/local/lib/miu/pr-stack.provider` to the same worker. `miu-release` uses
it to put the provider's worker back after a release that has no worker of its
own. A release from before providers ships its own `bin/miu-pr-stack`, and a
rollback to it uses that copy.

## The stack provider

`stack` is an object with these functions. Miu calls them inside its own
processes, as its own account.

| Function | Called by | Does |
|---|---|---|
| `available()` | dashboard | `true` when the provider's worker is installed. Test stacks run only when this is true, Settings has `stacks.on`, and Miu has a Sandbox account. |
| `createStacks({ runsDir, sandboxUser })` | dashboard, once | Returns the controller the dashboard drives every scan: `want(repo, number, role, pr, pair)`, `wantBase()`, `observe(key, { head, verdictAt, verdictHead })`, `scan({ open, liveKeys })`, `view(key)`, `list()`, `reload()`. `view` returns what the run page shows (`name`, `kind`, `state`, `text`, `urls`, `ready`, ...). |
| `prepareRun({ sandboxUser, selfRole, pr, sha, partners, areas, runDir, runsDir, log, sleep })` | `qa-run` | Waits for the run's stacks and signs the agent in. Resolves `{ hubs, infra }`: `hubs` becomes `context/hubs.json` (per side `pr`/`dev`: URLs, `applied`, and paths of storage states in `<run>/private/`), and `infra` holds notes for the report. A note that says `The pr Hub stack <name> is not ready` or `The dev Hub stack <name> is not ready` keeps the entry's turn in the queue while that stack is on its way. |
| `grantSessions(runDir, agentUser)` | `qa-run` | Lets the agent account read the sign-in states in `<run>/private/`. |
| `endSessions(runDir, endWp?)` | run end, dashboard clean-up | Synchronous. Ends the sessions the provider opened for this run while `private/` is still there. Returns the names of stacks whose sessions could not be ended. |
| `keepSessions(runDir, left)` | run end, dashboard clean-up | After Miu removed `private/`: lists `left` again so the next clean-up tries once more. |
| `rendererStub(runDir, port)` | `qa-run` | For Hubs on the QA machine (no test stacks): starts a stub the Hubs send renders to. Resolves `{ url, close }`. |

## The license provider

`license` is an object with these functions. `cache` is Miu's cache folder,
which holds the QA sites' `run.lock`: the process id of the run that has them.

| Function | Called by | Does |
|---|---|---|
| `admits(repo, pr, partners)` | `qa-run` | `true` when this pull request and its partners may have a licence (for xSpeed: same-org branches with names Sandbox accepts). |
| `grant(cache, sites)` | `qa-run` | Records that this run may activate the licence on `sites` (`{ pr, dev }`, each `{ id, domain, url }`). Returns `true` when granted. |
| `clear(cache, reset)` | `qa-run`, start and end | Removes any licence a grant allowed, resetting both sides with `reset(side)`. A grant left by a run that died is cleared by the next run. |
| `mayNeedCleanup(cache)` | `qasite reset` | `true` while a grant may still be in force. |
| `withLock(cache, use)` | `qasite reset` | Runs `use()` under the provider's licence lock. |
| `resetLicensed(cache, which, reset, { connection })` | `qasite reset <site> licensed` | Resets the site and activates the licence if this run's grant allows it. Resolves the reset result with `license` set to `active`, `unconfigured`, `otp_not_available` or `unavailable`. `connection()` returns Miu's Codex `{ bin, env }`. |
| `checkMailbox(bin, env)` | Settings, **Test Gmail connection** | Resolves `{ ok }`. |

A run asks for a licence only when `MIU_QA_LICENSE_OTP=1` is set on the
service.

## The xSpeed provider

xspeed-dev-setup keeps xSpeed's provider in `miu/provider/xspeed`, with its
own tests and installer (`miu/provider/README.md`).
