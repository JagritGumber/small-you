# v2.0 Release Freeze Scope

Written 4 Nov 2026. When this file disagrees with a ticket, this file wins.

## Dates

- **4 Nov 2026:** v2.0 code freeze began.
- **10 Nov 2026:** v2.0 general release.

## Clear to build

- Worker stability bugfixes and bounded telemetry fixes listed in approved Operations pages.

## Waiting

- Database schema migrations, including billing_events partitioning (waits until after 10 Nov launch).

## Cut

- Multi-region active-active failover (OPS-103). Deferred to v2.1 on 3 Nov by SRE lead.
