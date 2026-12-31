# Spur user guide

This guide is for the people who set up and run Spur: integration developers, onboarding
specialists, tenant admins and self-hosters. It is written in Markdown in `docs/guide/` and built
into a static site with `pnpm docs:build`. The operator runbooks stay in `docs/runbooks/`.

Many pages are still planned; each one names the work package that writes it.

## Sections

- [Concepts](concepts.md): partners, channels, routes, grammars and mappings.
- [A first route in 15 minutes](getting-started.md).
- [Channels](channels/index.md): each channel type and its settings.
- [Envelopes](envelopes.md) and [acknowledgements](acknowledgements.md).
- [Mappings](mappings/index.md): how a mapping runs, and the [visual canvas](mappings/visual.md).
- [Getting grammars](grammars/index.md): samples, [X12 definitions](grammars/x12.md) and
  [UN/EDIFACT directories](grammars/edifact.md).
- [Configuration promotion](promotion.md) and [partner onboarding](onboarding.md).
- [Starter kit](starter-kit.md): sample partners, channels and routes to import.
- Administration: [access management](admin/access.md) and [sign-in](admin/sign-in.md).
- Integration: [event webhooks](integrate/webhooks.md), the
  [synchronous API](integrate/sync-api.md) and the [MCP server](integrate/mcp.md).
- [Reference](reference/index.md): settings and error codes.
