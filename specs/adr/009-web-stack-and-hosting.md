# ADR-009: Web stack and hosting

Status: Accepted (Gate G0, 2026-12-21)
Date: 2026-12-21
Deciders: spec owner (gatekeeper), Gate G0
Spec refs: D-08; section 5 rows Frontend, UI kit, GraphQL client; section 4; section 14

## Context
- Section 5: Next.js is required by the brief. The console needs accessible primitives, data grids, a code editor and a lineage graph (section 14).
- Section 4: the web console runs as Next.js via OpenNext on CloudFront, Lambda and S3 in AWS, and `next dev` locally.
- Section 2 goal: serverless by default, nothing always-on in AWS except the database and NAT.
- Section 13: the console talks to the GraphQL API only, with typed operations and persisted queries in production.

## Decision
The section 20 default: OpenNext on AWS via CDK.

| Area | Choice | Version policy |
| --- | --- | --- |
| Frontend | Next.js 16 App Router, React 19.2 | Latest 16.x minor; apply monthly security releases ([Next.js blog](https://nextjs.org/blog)) |
| UI kit | Tailwind CSS 4, shadcn/ui on Radix, TanStack Table, Monaco Editor, React Flow, react-hook-form | Latest |
| GraphQL client | GraphQL Codegen client preset, trusted documents, TanStack Query | Latest |

## Alternatives
- Vercel. Not chosen as the default; the spec gives no reason.
- Amplify Hosting. Not chosen as the default; the spec gives no reason.

## Consequences
- `apps/web` is deployed by the CDK app (ADR-008) with an OpenNext construct, so hosting stays inside the AWS account with the rest of the stack.
- Monthly Next.js security releases must be applied (section 5 version policy).
- Persisted queries (trusted documents) mean the API accepts only known operations in production.
- No section 20 risk is specific to this decision.

## Revisit when
- Gate G0, if the gatekeeper changes D-08.
- OpenNext stops supporting the Next.js 16 features the console uses.
