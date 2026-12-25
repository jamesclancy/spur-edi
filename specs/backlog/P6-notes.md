# Notes for the P6 planner

Follow-ups flagged during P3 to P5 that belong to P6 (deployment, infrastructure, AWS entry points). P6 is
not planned yet, so they are recorded here instead of as work packages. Fold each into the P6 package named,
or into the one closest to it.

| # | Note | Belongs to | Flagged by |
| --- | --- | --- | --- |
| 1 | Set `SPUR_STORAGE_ORIGINS` in `infra/` to the payload bucket's regional origin, so the console's CSP `connect-src` allows presigned uploads and downloads (Q-480). | WP-603 (web via OpenNext) | PR #282 (WP-534) |
| 2 | The API task, and the migration Lambda, need the Amazon RDS CA bundle: `NODE_EXTRA_CA_CERTS` pointing at it, or `sslrootcert` in the database URL. `ssl: { rejectUnauthorized: true }` uses Node's default trust store, which lacks the RDS CA, so the API cannot connect to Aurora under `aws` without it. The migration Lambda can call `connectionConfigFor(runtime, url, '<its variable>')`. | WP-606 | PR #280 (WP-533) |
| 3 | Never set `NODE_TLS_REJECT_UNAUTHORIZED=0` on the API task (or any task) as a shortcut around note 2; it turns off certificate checks for every outbound connection, including the identity provider and partner channels. A CDK assertion or infra test should refuse it. | WP-606, infra tests | PR #280 (WP-533) |
| 4 | Cognito: require a verified email at sign-up and in federation attribute mappings (CR-039 option D, the second layer behind REQ-SEC-013). `SPUR_OIDC_USERINFO_URI` may need setting in the deployment once the API sits behind Cognito; discovery is the default. | WP-601, as CR-039 and WP-532 name it; section 18 lists Cognito under WP-603, so the P6 planner picks one | PR #281 (WP-532), CR-039 |
| 5 | The CR-038 network controls (option 3 of its Decision): the channel subnet, egress rules, and blocking the metadata service from the API and worker tasks, behind the application destination policy. | WP-601 (and WP-602 for the edge) | CR-038, WP-531 "Out of scope" |
| 6 | The `aws` worker channel registry must pass the destination policy built by `destinationPolicyFor('aws', allowedNetworks)` (WP-531), with the same `SPUR_CHANNEL_ALLOWED_NETWORKS` as the API. | WP-604 | WP-531 deliverable 4, PR #290 (WP-413) |

The WP-531 item "a host name that does not resolve gets a different message from a refused address" was not
covered by WP-531, so it was added there as AC9 (with Q-573) rather than noted here.

## Where the P6 plan put each note (2026-12-25)

| # | Work package |
| --- | --- |
| 1 | WP-603 (deliverable 4, AC3) |
| 2 | WP-606 (deliverable 3, AC4); the API's database credentials also follow Q-692 (WP-602b, WP-604b) |
| 3 | WP-606 (deliverable 4, AC5); WP-602b AC3 |
| 4 | WP-603b (Cognito sits there, as section 18 places it; `SPUR_OIDC_USERINFO_URI` set from the pool) |
| 5 | WP-601 (channel subnets and NACLs), WP-602 (function placement); Q-701 |
| 6 | WP-604b (deliverable 4, AC4 and AC5) |
