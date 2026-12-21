# ADR-010: Identity provider

Status: Accepted (Gate G0, 2026-12-21)
Date: 2026-12-21
Deciders: spec owner (gatekeeper), Gate G0
Spec refs: D-09; section 15 REQ-SEC-002; REQ-API-003; section 4

## Context
- REQ-SEC-002: identity is OIDC; Cognito in AWS, with SAML or OIDC federation to enterprise identity providers; MFA policy per tenant.
- REQ-API-003: users authenticate with OIDC bearer tokens; CLI and automation use API keys bound to a user and scopes.
- Section 4: Cognito (OIDC) in AWS, `mock-oauth2-server` locally.

## Decision
The section 20 default: Cognito, with generic OIDC in code.

## Alternatives
- Auth0. Not chosen as the default; the spec gives no reason.
- Microsoft Entra ID. Not chosen as the default; the spec gives no reason. Enterprise identity providers can still federate into Cognito (REQ-SEC-002).

## Consequences
- Code depends on the `TokenVerifier` port and generic OIDC, not on Cognito APIs, so another OIDC provider is a configuration and adapter change.
- Local development and tests use `mock-oauth2-server`.
- No section 20 risk is specific to this decision.

## Revisit when
- Gate G0, if the gatekeeper changes D-09.
- A customer's federation or per-tenant MFA need cannot be met by Cognito.
