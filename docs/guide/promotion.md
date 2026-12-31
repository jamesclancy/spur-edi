# Configuration promotion

Build and test a partner set-up in a test environment, then move the same configuration to
production. You export a **config bundle** from the source environment, preview what it would
change in the target, and apply exactly the change you previewed. You can do this in the console or
with the `spur` command line; both use the same API, so they give the same result.

Promotion needs the **Admin** role in the target tenant: the Config bundles screen is an Admin
screen, and the command line needs an Admin API key.

## What a bundle holds

A bundle is a `.zip` file. It holds one JSON file per kind of configuration, in this order, and a
manifest:

| File | What it holds |
| --- | --- |
| `partners.json` | Partners with their identifiers, attributes and acknowledgement settings |
| `partner-groups.json` | Partner groups and their members |
| `envelope-profiles.json` | Envelope profiles, tenant-wide and per partner |
| `channels.json` | Channels: type, direction, settings, schedule and filename template |
| `routes.json` | Routes and their inbound and outbound legs |
| `rules.json` | Translation rules |
| `grammars.json` | Grammars your tenant imported, and references to shared ones |
| `mappings.json` | Mappings with their published versions and test case names |
| `code-lists.json` | Code lists and their entries |
| `manifest.json` | Format version, source environment, export time, scope, counts and a SHA-256 hash of each file |

Items refer to each other by **code**, never by an internal id, so a bundle from one tenant applies
cleanly to another. Archived items are left out of an export.

A bundle can also carry, for a mapping, one **draft version** and **test cases with their input and
expected files**. An export from Spur never writes these, but an import accepts them: a prepared
bundle such as the [starter kit](starter-kit.md) can bring a draft that a Developer then publishes.
An import refuses a draft that differs from a draft the target already has for that mapping, and a
test case whose name the target already uses with other content.

## What a bundle never holds

A bundle never carries a secret. Channel passwords and private keys, envelope passwords and any
other secret setting are removed on export, and an import never takes a secret from a bundle, even
from one edited by hand. Secrets stay as placeholders: the secret must already exist in the target
environment, or an Admin sets it there after the import (see [After an import](#after-an-import)).

When an import updates a channel that already has a secret in the target, the channel keeps that
secret. A channel the import creates starts with no secret.

Bundles also never hold users, API keys, audit entries, documents, runs or counter values.

## Scope: all or selected

When you export, you choose the scope:

- **All configuration** exports every item that is not archived. On import, an `all` bundle is the
  whole configuration: a partner, channel, route or translation rule that is active in the target
  but missing from the bundle is listed as a **delete** and applied by making it inactive. Nothing
  is removed from the database. Partner groups and tenant-wide envelope profiles travel only in an
  `all` bundle.
- **Chosen entities** (`selected` in the manifest) exports the partners, channels, routes, rules,
  grammars, mappings and code lists you tick. A chosen partner brings its own envelope profiles,
  and the route and channels of its acknowledgement leg. A `selected` bundle **never deletes**
  anything in the target; it only creates and updates.

On import, items are matched by code. An item in the bundle that the target does not have is a
**create**; one that differs is an **update**. An item the target has archived is restored when the
bundle names it, and the preview shows it as an update from an archived item.

## Preview, diff hash and apply

An import is always two steps:

1. **Preview.** Spur reads the uploaded bundle, compares it with the target and lists every change,
   grouped by kind, with a before and after view of each item. The preview also gives a **diff
   hash**: a fingerprint of exactly this set of changes against the target as it is now.
2. **Apply.** You apply with the diff hash you saw. If the target changed after your preview, or
   the bundle is a different file, the hash no longer matches and nothing is applied; preview again
   and check the new diff.

The apply writes every change in one transaction and records it as an **import run**, which you can
follow on the Runs screen. If any change fails, nothing is written.

### The ambiguity check

Spur picks the translation rule for a document by score and priority. Two active rules that match
the same documents with the same score and priority are a tie, and Spur refuses every change that
would create one. A bundle is no exception: if the configuration after the import would contain a
tie, the preview and the apply refuse the bundle with
[`AMBIGUOUS_TRANSLATION`](reference/errors.md#AMBIGUOUS_TRANSLATION) and name the rules. Change a
priority or a partner filter in the source, export again, and preview again.

A bundle with a setting that fails validation, such as a channel destination the tenant may not
use, is refused with [`CONFIG_INVALID`](reference/errors.md#CONFIG_INVALID), naming the item and
the field.

## The console path

Open **Admin > Config bundles**. The table lists the bundles exported from this environment, with
a **Download version** link for each.

In the source environment:

1. Under **Export a bundle**, choose **All configuration** or **Chosen entities** and tick what to
   export.
2. Select **Export bundle**. The new version appears in the table; download it.

In the target environment:

1. Under **Import a bundle**, choose the file and select **Upload and preview**.
2. Read the preview: for each kind, the number of creates, updates and deletes, and each item's
   before and after view. The first characters of the diff hash are shown next to the summary.
3. Select **Apply this diff**. The screen follows the import run and reports how many changes were
   applied. If the configuration changed since your preview, the screen says so and offers
   **Preview again**.

## The CLI path

`spur config` runs the same export, preview and apply from a terminal or a CI job.

Set the API key in the environment, never as a flag, so it stays out of your shell history:

```sh
export SPUR_API_KEY=...      # an Admin API key for the environment you talk to
export SPUR_API_URL=https://api.test.example.com
```

The command never prints the API key, and never prints a download or upload URL's signature.

### CLI usage

```text
Usage: spur config pull [--api <url>] [--all | --partner <code> ...] --out <file.zip>
       spur config diff [--api <url>] <file.zip> [--json]
       spur config push [--api <url>] <file.zip> (--expect-hash <hash> | --yes) [--no-wait]

Promotes configuration between environments through the GraphQL API (an admin API key).
pull exports a config bundle and saves it; diff uploads a bundle and prints the changes it
would make and their diff hash; push uploads, previews, and applies only when the previewed
hash is the one given (or with --yes after printing the diff), then waits for the import run.

Environment:
  SPUR_API_KEY   the API key (required; never a flag, so it stays out of shell history)
  SPUR_API_URL   the API URL when --api is not given; https unless the host is localhost

Exit codes: 0 ok, 1 the API refused, the hash differs or the run ended in error, 2 usage error.

Options:
  --api <url>            the API, such as https://api.example.com
  --all                  pull: every configuration entity (the default)
  --partner <code>       pull: a partner and what it uses; repeat for more
  --out <file.zip>       pull: where to write the bundle
  --force                pull: overwrite --out if it exists
  --json                 diff: print the diff as JSON
  --expect-hash <hash>   push: apply only if the target's diff hash is this one
  --yes                  push: apply the diff it prints without a hash
  --no-wait              push: print the run id once the apply is accepted
  -h, --help             show this help
```

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Done. For `push`, the import run ended `OK`. |
| `1` | The API refused, the target's diff hash is not the one given, or the import run ended in error. |
| `2` | A usage error, such as a missing option, a missing `SPUR_API_KEY` or a file that is not a bundle. |

### From test to production with the CLI

This example promotes two invented partners, `HARBOUR-FOODS` and `PINEWOOD-TOOLS`, from the
`test` environment to `production`.

Export from `test`:

```sh
export SPUR_API_KEY=...      # an Admin key for test
spur config pull --api https://api.test.example.com \
  --partner HARBOUR-FOODS --partner PINEWOOD-TOOLS --out partners.zip
```

Preview in `production`, and note the diff hash it prints:

```sh
export SPUR_API_KEY=...      # an Admin key for production
spur config diff --api https://api.example.com partners.zip
```

```text
partner
  + HARBOUR-FOODS (create)
  ~ PINEWOOD-TOOLS (update)
2 changes
diff hash: 3f9a...
```

Review the changes (add `--json` to see each item's before and after, secrets shown as
placeholders), then apply with that hash:

```sh
spur config push --api https://api.example.com partners.zip --expect-hash 3f9a...
```

`push` previews again and applies only if the hash is still the one you reviewed; otherwise it
prints the new diff, applies nothing and exits with `1`. It then waits for the import run and exits
with `0` when the run ends `OK`. In a pipeline that has a person approve the diff, run `diff` in one
step and `push --expect-hash` in the next. `--yes` applies whatever diff it prints, without a hash;
keep it for environments you can rebuild.

## After an import

1. **Set secrets.** An Admin sets them: open **Config > Channels**, find each channel whose
   **Secret** column says **Not set**, and select **Set secret**. Envelope passwords are
   references to the secret store, such as
   [`recipientReferenceRef`](reference/envelopes.md#edifact-recipientReferenceRef): the secret must
   exist in the target's secret store, and a profile the import created needs its reference set
   again on the partner's page.
2. **Check channels.** Select **Test connection** on each new or changed channel. Hosts, users and
   paths often differ between environments; edit them before you turn the route on.
3. **Check rules.** On **Config > Translations**, use the "which rule fires" check for the
   partners you promoted.
4. **Watch the first documents.** Each partner's [go-live checklist](onboarding.md#go-live-checklist)
   shows whether test documents have gone each way and whether the test indicator is still on.

To set up the next partner like one you already have, see [Partner onboarding](onboarding.md).
