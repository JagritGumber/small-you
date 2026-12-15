---
title: Security Boundaries
section: Security
approved: true
---

# Security Boundaries

- Refresh tokens must expire strictly within their TTL plus at most 30 seconds of clock skew.
- Debug log serializers must never emit raw `Authorization` headers or session cookies.
- Enterprise SAML SSO session binding will reuse the refresh token validator once Legal signs off on the SAML spec.
