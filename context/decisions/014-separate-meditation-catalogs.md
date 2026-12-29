# Decision: Separate meditation catalogs with shared client services

## Context

App B needs its own catalog and private practice history. Shipped BecomingOne clients
query unfiltered table names; adding a catalog column would expose App B rows to them.

## Decision

Add `meditation_` versions of the five BecomingOne content/history tables, with the same wire
shape, owner RLS, column grants, and Realtime publication for user history. Both apps use
one client service implementation selected by an explicit table map. Existing tables and
clients remain unchanged. No content is copied or invented from design mockups.

## Alternatives and consequences

A catalog column would require changing old clients or header-sensitive RLS; Realtime does
not reliably supply those request headers. Separate projects would duplicate services.
Separate tables require future schema changes to cover both catalogs, but preserve existing
clients and Realtime semantics. Catalog selection is not a paid entitlement boundary:
content is readable by authenticated users; personal rows are always owner-scoped.

## Outcomes

Migration and client selection added; production rollout and App B content ingestion remain
separate release steps. Daily movement and meal planning are device-local in this version.

## Related

- [Guided Meditations](../intent/feature-guided-meditations.md)
- [Database as Authority](002-database-as-authority.md)

## Status

- Created: 2026-09-13
- Status: Accepted
