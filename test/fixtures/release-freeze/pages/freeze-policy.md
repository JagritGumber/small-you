---
title: v2.0 Freeze Policy
section: Operations
approved: true
---

# v2.0 Freeze Policy

During the v2.0 release freeze (4 Nov to 10 Nov 2026):

- Stability bugfixes and bounded telemetry fixes in application workers are cleared to merge after review.
- Database schema migrations and multi-region feature changes wait until after launch.
- After launch, the billing_events partition migration will coordinate with webhook retention settings.
