# Deploy runbook

How `.github/workflows/deploy.yml` deploys spur, how to turn it on, and what to do when a
release goes wrong (section 16 "Operations", WP-606).

## What the workflow does

- A push to `main` deploys the `test` environment.
- A tag `v*` deploys `staging`, then `prod` once a required reviewer approves the `prod`
  GitHub environment.
- Pull requests never run it. Pull request CI holds no AWS credentials and assumes no role.

Each deploy job runs in this order. `tools/repo-checks` fails CI if the order changes.

1. For `staging` and `prod`: refuse the tag unless its commit is on `main`
   (`git merge-base --is-ancestor`). A tag run uses the workflow of the tagged commit, so this
   stops a tag on an unreviewed commit before the job holds any credentials.
2. Install and synthesize the cloud assembly for the environment, once (`cdk.out`).
3. Build the CycloneDX SBOM of the repository and keep it as a build artifact
   (`sbom-<env>.cdx.json`, REQ-SEC-010). This runs before the job holds any AWS credentials.
4. Assume the environment's deploy role through GitHub OIDC. There are no long-lived keys and
   no secrets.
5. Deploy `spur-<env>-migrate`. CDK also deploys the stacks it imports from (keys, network,
   data, search) first, so any change to those stacks rolls out before `migrate` runs and before
   the new code goes live. Those stacks follow expand-then-contract too: the running code must
   keep working with them (Q-781). No application code changes in this step.
6. Invoke `spur-<env>-migrate` synchronously (`--invocation-type RequestResponse`) with
   `{"command":"migrate"}`. It:
   - reads the owner and app database secrets;
   - creates `spur_app` if it is missing and sets its password from `spur/<env>/db/app`;
   - fails if `spur_app` could step around row-level security: SUPERUSER, BYPASSRLS or CREATEROLE,
     or membership, direct or not, of `spur_owner`, `rds_superuser` or a role with those attributes;
   - applies the pending migrations under an advisory lock;
   - installs the OpenSearch index template and ISM policy.

   The job stops here if the invocation returns `FunctionError`. The step prints only the applied
   migration ids and the search names.
7. `cdk deploy --all` from the same assembly. This is the step that puts the new workers, api and
   inbound code live (Q-781).

After step 7, if the auth stack changed, CloudFormation has written its provider list back onto
the console app client, dropping each tenant's SSO provider. `spur-<env>-provider-reconcile` puts
them back on its own: the rule `spur-<env>-auth-stack-updated` starts it on the auth stack's
`UPDATE_COMPLETE` or `UPDATE_ROLLBACK_COMPLETE`, and the 15-minute schedule covers a lost event
(WP-810b, SPEC-Q-1083). To confirm it ran, look in `/aws/lambda/spur-<env>-provider-reconcile`
for an `identity_provider.reconcile` line with `failed` 0 after the deploy; the alarm
`spur-<env>-identity-provider-reconcile` fires if it failed (runbook
[identity-provider-reconcile.md](identity-provider-reconcile.md)).

Each environment has its own concurrency group, and a running deploy is never cancelled by a
newer one; the newer run waits.

## Turning it on (Q-690)

Nothing deploys until the spec owner does all of this:

1. Bootstrap CDK in each account and region (`cdk bootstrap aws://<account>/<region>`).
2. In each account, create an IAM OIDC identity provider for `token.actions.githubusercontent.com`
   with audience `sts.amazonaws.com`.
3. Create one deploy role per environment. Its trust policy allows
   `sts:AssumeRoleWithWebIdentity` from that provider only when:
   - `token.actions.githubusercontent.com:aud` is `sts.amazonaws.com`;
   - `token.actions.githubusercontent.com:sub` is `repo:<owner>/<repo>:environment:<env>`.

   Give the role only what is needed to assume the CDK bootstrap roles (`cdk-*-deploy-role`,
   `cdk-*-file-publishing-role`, `cdk-*-lookup-role`) and to `lambda:InvokeFunction` on
   `spur-<env>-migrate`.
4. Create the GitHub environments `test`, `staging` and `prod`:
   - give `prod` required reviewers;
   - limit `staging` and `prod` to `v*` tags and `test` to `main`;
   - set these environment variables in each: `SPUR_AWS_DEPLOY_ROLE_ARN`, `SPUR_AWS_ACCOUNT_ID`,
     `SPUR_AWS_REGION`, and `SPUR_AWS_AZS` when the region is not the config's.
5. Keep the tag ruleset "Protect release tags" (Settings → Rules → Rulesets, created by the spec
   owner on 2026-12-26). It targets `refs/tags/v*` and lets only repository admins create,
   update or delete those tags. Without it, anyone with write access could push a `v*` tag and get
   `staging` credentials: the environment's tag filter and the role's `sub` condition both allow
   any `v*` tag. The workflow's own check that the tag's commit is on `main` is the second layer.
   Required reviewers on `staging` as well are optional.
6. Set the repository variable `SPUR_DEPLOY_ENABLED` to `true`.

While `SPUR_DEPLOY_ENABLED` is not `true`, only the `deploys disabled` job runs. It prints a notice
and holds no credentials.

## The Transfer Family server (WP-844)

`inbound.transfer` in `infra/cdk/src/config/<env>.ts` decides whether the environment has an AWS
Transfer Family server. The server is billed per enabled protocol per hour whether or not a
partner connects, and its internet-facing endpoint holds one Elastic IP per availability zone, so
the committed `test` config leaves the block out (spec owner, 2027-01-01). `staging` and `prod`
keep it, with SFTP and AS2.

With the block present, the inbound stack creates the server, its security group, Elastic IPs,
logging and access roles, the `spur-<env>-transfer-as2-events` rule and the
`spur-<env>-transfer-server-*` outputs; the deliver function and the large task may start AS2
connector transfers; `spur-<env>-eventbridge-delivery-failed` watches the AS2 rule; and every
function gets `SPUR_TRANSFER_ENABLED=true`.

With the block left out, none of those exist and no function has `SPUR_TRANSFER_ENABLED`. Partners
cannot push over SFTP or AS2. The API and the workers then refuse `as2` channels: saving one
returns `CONFIG_INVALID` on `input.type` with the message "AS2 is not available in this
deployment: it has no AWS Transfer Family server", and the connection test and every send on an
`as2` channel fail with the same error, without calling Transfer Family. `sftp-server` has no
adapter yet and is refused as an unknown type either way.

To turn the server on or off, add or remove the block and deploy. Removing it deletes the server;
its Elastic IPs follow the environment's removal policy (retained in `staging` and `prod`), and
partners who allow-listed them must be told. Check an `as2` channel's connection test after
turning it on.

## Expand, then contract (REQ-DB-005)

`migrate` runs before the new code goes live, so for a while the old code runs on the new schema.
Every migration must therefore be safe for the release before it:

- **Expand** in release N: add tables, nullable columns, or columns with defaults, plus new
  functions and grants. The code of release N-1 must keep working.
- **Contract** in a later release, once no running code uses the old shape: drop the column or
  table, or tighten the constraint.
- Never rename in place. Add the new name, copy the data, move the code over, then drop the old
  name in a later release.

## Fixing forward (REQ-DB-007)

There are no down migrations, and an applied migration file must never change: `migrate` refuses a
changed checksum.

- **`migrate` fails.** The job stops before the new code goes live, and the old code keeps running.
  Each migration runs in its own transaction, so the failed one left nothing behind. Write a new
  migration or a fix, merge it, and let the workflow run again. Re-running `migrate` applies only
  what is still pending.
- **The new code is bad but the schema is fine.** Revert the code on `main` (or tag a fixed
  release) and let the workflow deploy it. The expanded schema serves both versions.
- **A migration was wrong but applied.** Add a new migration that corrects it. Do not edit the
  applied file and do not restore a snapshot unless data was lost. Point-in-time recovery
  (NFR-12) is the last resort.

To run `migrate` by hand with the deploy role:

```sh
aws lambda invoke --function-name spur-<env>-migrate \
  --cli-binary-format raw-in-base64-out --payload '{"command":"migrate"}' out.json
```

Its log goes to `/aws/lambda/spur-<env>-migrate`. It never contains a URL, a password or a secret
value.
