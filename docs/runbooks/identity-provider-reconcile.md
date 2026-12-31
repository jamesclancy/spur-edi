# Identity provider reconcile failed

`spur:alarm-id` = `identity-provider-reconcile`. Alarm `spur-<env>-identity-provider-reconcile`.
Fires on any `Errors` of the function `spur-<env>-provider-reconcile` in 15 minutes (WP-810b).

## What it means

CloudFormation owns the console app client and writes the auth stack's provider list back onto it
on every update, which drops each tenant's single sign-on provider. `provider-reconcile` puts them
back from the database after each auth-stack deploy (rule `spur-<env>-auth-stack-updated`) and
every 15 minutes (schedule `spur-<env>-identity-provider-reconcile`). A run that failed for one or
more providers raises this alarm: tenant SSO may be off for some tenants, whose users cannot start
a sign-in through their own provider until a run succeeds. Passwords and platform providers are
not affected. A disabled tenant provider may also still be offered (Q-1084).

## First checks

- The function's logs, the summary and each failure:
  `fields @timestamp, message, checked, failed, provider, operation, errorName | filter message like /identity_provider.reconcile/`
  Each failure line names the provider (`spur-` and a short form of the tenantId), the operation
  (`enable` or `disable`) and the AWS error name only, never provider details or a secret. Lines
  carry no runId or traceId: one run covers every tenant.
- Whether the next scheduled run (within 15 minutes) succeeded: the alarm returns to OK.
- `Throttles` and `Duration` of the function on the dashboard; a run near 5 minutes waited on the
  provider-list lock or on Cognito.

## Likely causes

- Cognito throttling (`TooManyRequestsException`) during a busy deploy: the next run usually
  succeeds.
- `NOT_FOUND`: a row whose provider no longer exists in the pool (deleted by hand). The tenant
  admin sets the provider again, or removes it, from the console.
- `NotAuthorizedException` or an access error: the role `spur-<env>-provider-reconcile` lost one
  of `DescribeIdentityProvider`, `DescribeUserPoolClient` or `UpdateUserPoolClient`.
- Database errors (the RDS Proxy, the application secret): the run fails before any provider.

## Actions

- Run it by hand (any input the function accepts):
  `aws lambda invoke --function-name spur-<env>-provider-reconcile --cli-binary-format raw-in-base64-out --payload '{"source":"spur.identity-provider-reconcile","detail-type":"Scheduled Reconcile"}' out.json`
  The response is `{"checked":N,"failed":0}` when every provider is in step.
- Compare the console client's providers with the enabled rows:
  `aws cognito-idp describe-user-pool-client --user-pool-id <pool> --client-id <client> --query UserPoolClient.SupportedIdentityProviders`
- Fix the permission or the missing provider, then run it again.

## Escalate

When runs keep failing after two scheduled runs, when a whole deploy's worth of tenants report
they cannot sign in with SSO, or when the console client id changed (a replaced client breaks more
than SSO and is a deploy review matter).
