Spur is built for four kinds of organisation.

- **Retailers and buyers** send orders to their suppliers and receive invoices, despatch advices
  and acknowledgements.
- **Suppliers and manufacturers** turn their customers' EDI into the CSV, JSON or XML their own
  systems read, and send their answers back as EDI.
- **Logistics and fulfilment providers** collect files over SFTP, FTP, AS2, HTTP or mail and
  deliver each one in the format and over the channel its recipient expects.
- **Integrators and software teams** run Spur for others, with each customer in its own isolated
  tenant.

Inside a tenant, each person has one of four roles. Each role can do everything the roles below it
in the table can. The console hides or disables what a role may not do, and the API checks every
request again.

| Role | What they do with Spur | See dashboards, lists and traces | Download payloads, retry and resend | Edit and publish configuration | Manage people, keys and secrets |
| --- | --- | --- | --- | --- | --- |
| Admin | Runs the tenant: invites people, sets their roles, creates API keys, sets channel secrets and applies config bundles. | Yes | Yes | Yes | Yes |
| Developer | Builds the integrations: partners, channels, routes, grammars, mappings and code lists, and publishes them. | Yes | Yes | Yes | No |
| Operator | Runs the daily flow: follows files, downloads payloads, and retries, reprocesses or resends documents. | Yes | Yes | No | No |
| Viewer | Watches the flow: dashboards, lists, traces and metadata, with every configuration screen read-only. | Yes | No | No | No |

A membership can also be limited to some partners: an Operator or a Viewer who sees only those
partners' files and documents. Read [access management](admin/access.md) for every permission.
