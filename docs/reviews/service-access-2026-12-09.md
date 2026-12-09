# MCP service access review — December 9, 2026

Scheduled recheck of the [October 20, 2026 review](service-access-2026-10-20.md),
plus a new Grok connector profile. Review dates stay advisory: an overdue
`reviewAfter` reports `reviewDueIds` and never cuts access off.

## Sources rechecked

- [ChatGPT plugin guidelines §5](https://developers.openai.com/plugins/plugin-guidelines): unchanged in substance. Selling digital products, explicitly including tokens and credits, is not allowed; checkout and purchase-initiation links are prohibited; signing in to an existing paid account is allowed. The page does not address spending already purchased credits, so treating them as an existing entitlement remains our scoped interpretation, not vendor certification.
- [Claude interactive connectors](https://support.claude.com/en/articles/13454812-use-interactive-connectors-in-claude): unchanged. Purchases through a connector's in-chat views are not supported.
- [Cursor Marketplace Publisher Terms §3.1](https://cursor.com/marketplace-publisher-terms) (last updated May 6, 2026): unchanged. No direct or indirect fees for access to or use of a marketplace plugin. The page now carries a "Cursor is now Grok Build" banner; the marketplace restriction is kept as written and is not applied to grok.com connectors, which are a different surface.
- [VS Code MCP servers](https://code.visualstudio.com/docs/agent-customization/mcp-servers): unchanged. Direct authenticated server connections are supported; no commerce rule.
- [MCP authorization 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization): the October summary overstated it. Authorization is optional for MCP; when HTTP authorization is used, audience binding and PKCE are required. This service still requires authentication by its own choice. A [2026-07-28 revision](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) deprecates Dynamic Client Registration in favor of Client ID Metadata Documents and adds RFC 9207 issuer validation; it does not change callback-based profile classification.

## New: Grok custom connectors

- [Grok connectors](https://docs.grok.com/grok/connectors) documents custom MCP connectors for Grok users; [connector management](https://docs.grok.com/grok/connector-management) requires a Business/Enterprise admin to add them first.
- No xAI page checked publishes a rule about commerce, paid access, upsells or checkout links through connectors. The xAI legal index returned 403 and was not reviewed. Absence of a rule is not permission.
- xAI does not document the OAuth callback. Third-party server reports show grok.com registering `https://grok.com/connectors-oauth-exchange-code/` (older reports: `https://grok.com/connectors/oauth/callback`). Both classify as `grok-connector` (https, host exactly `grok.com`, no credentials); confirm the exact value from a live registration.

Decision: `grok-connector` is a known profile with no bundled restriction. It is
blocked for paid access until a deployment adds an explicit review for it, the
same as direct connections. Checkout, MCP Apps and elicitation in Grok remain
unverified until exercised in a live session.

## Scope of evidence

Source review plus package regression tests. No host was exercised live for this
review, and it does not certify Grok, list a marketplace plugin or perform a purchase.
