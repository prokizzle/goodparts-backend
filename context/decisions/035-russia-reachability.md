# 035 — Russia stays out: no route around the Cloudflare throttle is worth building

**Status: Accepted 2026-10-24** (GOO-1167 spike, Nick). Nothing is built. It applies to
the Russia availability Nick removed from the App Store and Play on 2026-10-21, and to any future
request to bring Russia back.

## Context

Since 2025-06-09, Russian ISPs have throttled connections to Cloudflare. Each TCP connection
freezes after about 16 KB from the server. The ISP sends no reset, so the client waits until it
times out. GoodParts' API host, `leedktubqleobkmejral.supabase.co`, is behind Cloudflare. That is
REST, Auth, Storage, Realtime and the edge functions.

On 2026-10-21 one launch from Russia failed its bootstrap and its bind (GOO-1160, GOO-1162).
Supabase's edge logs show every read answered 200 in under 0.5 s, from colo HEL with
`cf.country` RU. None of the responses reached the phone. GOO-1160 tags these failures
`network_reachability: requests_sent_no_response`.

The spike asks whether another route could serve users in Russia, and at what cost.

### What the app talks to

Resolved on 2026-10-24 from outside Russia:

| Host | Used for | Network |
| --- | --- | --- |
| `leedktubqleobkmejral.supabase.co` | REST, Auth, Storage (audio up to 63 MB), Realtime, edge functions | Cloudflare (104.18.x, 172.64.x) |
| `u.expo.dev`, `assets.eascdn.net` | EAS Update manifests and bundles | Cloudflare (104.18.x) |
| `worker.goodparts.ai` | The vault (sealed reads, export), webhooks | AWS EC2 us-east-1, Caddy, Elastic IP 44.219.70.203 |
| `api.revenuecat.com` | Purchases | AWS CloudFront |
| `us.i.posthog.com`, `eu.i.posthog.com` | Analytics, after consent | AWS ELB |
| Sentry ingest | Crash reports | Google Cloud (34.160.x) |

Cloudflare is not the only problem. OTA updates are on Cloudflare too, so a fix to the API path
alone leaves users in Russia on their store build's bundle.

### What is known about the throttle

The sources are listed at the end.

- **Foreign data centres are throttled too, not just Cloudflare.** Cloudflare's own post says
  Hetzner, DigitalOcean and OVH are affected. The net4people report says the rule matches a TLS
  connection to an address outside Russia in a foreign data-centre AS, and its checker tests
  Google Cloud ranges. No source we found tests AWS us-east-1 directly. The rule as reported
  covers AWS, so the safe assumption is that `worker.goodparts.ai` is throttled the same way.
- **The quota is per TCP connection, not per request.** It is about 25 packets in either
  direction, which is about 16 KB of payload. Splitting a response into several HTTP requests on
  one connection does not help. Only fresh TCP connections reset the quota.
- **It does not depend on the protocol.** HTTP/1.1, HTTP/2, HTTP/3 over QUIC, TLS 1.2 and 1.3
  are all affected. Raw TCP is limited too. Only SSH-like traffic was reported to pass.
- **Allowlists are taking over.** The censor exempts traffic by SNI and, in a later update, by
  destination CIDR. During mobile shutdowns, which are now frequent and in some regions
  continuous, only a registry of approved services works. Getting on it needs Russian legal
  presence and SORM equipment.
- **It varies by ISP and region.** Mobile operators (MTS, Megafon, Beeline, t2, Yota) apply it
  most. Rostelecom and MGTS are confirmed on fixed lines too.

### Measurement

**The acceptance criterion "measured reachability from at least one RU network" is not met.**
It was closed unmeasured: there is no tester in Russia, and the recommendation holds without the
measurement (Nick, 2026-10-24).
The one real measurement is the GOO-1160 session itself: Cloudflare, from an RU network, failed.
There is no measurement of AWS from Russia. Russian data-centre vantage points, such as
check-host.net nodes, would not show it either, because the throttle sits on consumer ISPs. A
valid test needs a phone or home line inside Russia. It would run the hyperion-cs `tcp-16-20`
browser checker, and fetch a 64 KB file from `worker.goodparts.ai` and from Supabase on fresh
connections. That needs a person in Russia or a paid residential vantage, which is Nick's call.
This record does not depend on it: its recommendation holds even if AWS passes.

## Options

Each option is scored on whether it would work, cost, risk, privacy and effort.

### A. The worker host as the API front (Caddy on `worker.goodparts.ai`)

Caddy would reverse-proxy `/rest`, `/auth`, `/storage`, `/realtime` and `/functions` to Supabase.
The app would use it as its Supabase URL for users who need it.

- **Would it work?** Only if AWS us-east-1 is not throttled, and the reports say foreign
  data-centre ranges are. Even if it is clear today, AWS address space is easy to add to the rule.
  OTA updates would still fail (option E).
- **Cost:** little money. Egress is $0.09/GB, plus a larger instance if audio uploads go through
  it: a `t4g.micro` has 1 GB of RAM and burst credits.
- **Risk:** the worker box becomes a single point of failure for the API, not only for the queue.
  An ordinary worker release replaces only the worker container and reloads Caddy in place
  (`backend/worker/aws/host-release.sh`), so routed API traffic would survive it; a Caddy image
  change, a host patch or reboot, or a lost instance would be an API outage for routed users. A
  front for everyone would add a us-east-1 hop to every request from Europe.
- **Privacy:** no new subprocessor, since AWS is already one (the worker, Bedrock). But the box
  would see every API request in plaintext, including Auth tokens and journal writes, where today
  it sees only vault calls and the worker's own reads. That widens what the data map (031) says
  the host can see.
- **Effort:** medium. That means Caddy routes with WebSocket upgrade for Realtime, large-body
  limits for Storage, rate limiting, logs that keep bodies out, the OAuth callback URL for Apple
  and Google, a second Supabase URL in the app, and per-user routing (option F).

### B. A relay in Russia (a VPS in a Russian data centre)

The phone would talk to a domestic address, which the TSPU does not throttle, and the relay would
talk out to Supabase.

- **Would it work?** Probably, while domestic-to-foreign data-centre traffic is not throttled.
  That is the circumvention pattern the reports describe. The relay must pass TLS through, not
  terminate it. That means a Supabase custom domain (option D) behind geo-DNS (for example Route
  53 geolocation), so Cloudflare still sees our hostname in the SNI.
- **Cost:** about $5–15/month for the VPS, $10/month for the custom domain, and Route 53.
  Paying a Russian host from outside Russia is hard: Western cards do not work, and sanctions
  screening of the provider would be needed.
- **Risk:** the host sits under Russian jurisdiction, with SORM access and orders to block
  "circumvention". A relay that serves foreign traffic to Russian users is the kind of node the
  regulator looks for. It is one VPS with no failover.
- **Privacy:** a new subprocessor in Russia. Even with TLS passed through, it sees client IP
  addresses, timing and sizes, and the Russian state can read its logs. It would need a
  disclosure in the privacy policy and the consumer-health policy. This conflicts with how the
  product describes itself.
- **Effort:** high, and it never ends: geo-DNS, a second OAuth callback, monitoring of a host we
  cannot easily reach or pay for, and incident response under another legal system.

### C. Chunked or small responses

This means designing every exchange to fit inside the quota.

- **Would it work?** No. The quota counts packets per connection in both directions, and the TLS
  handshake alone (the certificate chain) uses a large part of it. Every request would
  need a new TCP and TLS connection. React Native's fetch runs on NSURLSession and OkHttp, which
  pool connections, and the app cannot force a new one per request. Audio uploads of up to
  63 MB would need thousands of connections. A Realtime WebSocket would freeze after about 25
  packets, which is a few minutes of heartbeats. OTA bundles are megabytes.
- **Cost, risk, privacy:** not assessed past the point where it fails.
- **Effort:** very high, a rewrite of the client transport. Rejected.

### D. A Supabase custom domain or vanity subdomain

- **Would it work?** No, not on its own. A custom domain is a CNAME to
  `leedktubqleobkmejral.supabase.co`, served by the same Cloudflare edge. A vanity subdomain is
  still `*.supabase.co`. The ISP rule matches Cloudflare's addresses, not our hostname.
- **Cost:** a paid add-on, about $10/month on the Pro plan. Only one domain per project.
- **Privacy:** no change.
- **Effort:** low, plus a new OAuth callback URL for Apple and Google. It is only useful as the
  SNI half of option B.

### E. EAS Update delivery

- **Would it work?** No. `u.expo.dev` and `assets.eascdn.net` are on Cloudflare. A user in Russia
  launches the bundle that shipped with the store build and never gets an OTA.
  `fallbackToCacheTimeout` is not set, so the launch is not delayed by the failed check. The app
  just stays old.
- **Fix:** self-host updates with the expo-updates protocol on our own host. That only moves the
  problem to a foreign data centre (option A) or a Russian relay (option B), and it adds a
  release path that must stay in step with EAS for every other user.
- **Effort:** medium to high, for one market.

### F. Picking the route per network

This is needed by A and B, unless the change applies to every user.

- **In one build:** the app could probe Supabase at launch and switch its base URL when the probe
  matches `requests_sent_no_response`. The Supabase client is created once at import
  (`src/supabase/config.ts`), so switching means rebuilding the client and its Auth session
  storage. That is a medium change, and the session's refresh token must work through both
  hosts. Region from the store or locale is a weaker signal: it misses travellers and catches
  VPN users.
- **In a separate build:** a Russia-only binary would double store review and OTA channels.
  Rejected.

## Things outside the network that also block Russia

- **Nobody can pay.** Google Play suspended its billing for Russian users in 2022. Since
  2026-04-01 the four large Russian mobile operators no longer let users top up an Apple ID
  balance, and that top-up was the last way to pay for App Store purchases there. A user in
  Russia would reach the 5-take trial and have no way to subscribe.
- **Data localisation.** On the strictest reading of Russia's personal-data law (152-FZ, article
  18(5)), an operator that targets Russian users must first record their personal data in
  databases located in Russia. GoodParts holds journal content of a health-adjacent kind in the
  US. Bringing Russia back as a targeted market would mean a Russian database, which Decision
  031 and the data map do not allow. This is a reading, not legal advice. There is no counsel,
  so we build to the strictest reading.
- **The stores.** Apple removes apps in Russia at Roskomnadzor's request, near-monthly for VPN
  apps. An app that routes around the throttle is exposed to that.

## Recommendation

**Keep Russia out of the App Store and Play. Build none of options A–F.** This is a no-go for
bringing Russia back, for three reasons:

1. **No route has evidence that it works and stays working.** The only route that probably works
   today (B) means a Russian subprocessor that the Russian state can read. That is not
   acceptable for journal data.
2. **OTA is blocked as well.** Even a working API route leaves users with no updates, so no
   safety fixes, unless a second delivery system is built for one market.
3. **The product cannot function there commercially or legally.** No payment route exists, and
   localisation law points to a Russian database.

What to keep:

- **GOO-1160's detection stays.** Its "may be blocking" copy covers users who installed before the
  removal, travellers, and any other country that copies the method.
- **One cheap check, if Nick wants data.** If a tester inside Russia is available, ask them to run
  the `tcp-16-20` checker and the 64 KB fetches above, and record the result here. That would
  satisfy the measurement criterion, but it would not change this recommendation unless AWS
  passes and the other three blockers have also gone.

## When to revisit

Reopen this only if all three of the following are true:

1. The Cloudflare throttle is lifted, or a measured route reaches Supabase and EAS from more
   than one Russian ISP, including a mobile one.
2. Apple or Google payments work for Russian users again.
3. There is a data-residency answer that does not put journal data in Russia.

## Sources

- Cloudflare, "Russian Internet users are unable to access the open Internet" (2025-06-26):
  https://blog.cloudflare.com/russian-internet-users-are-unable-to-access-the-open-internet
- net4people/bbs #490, "[Russia] Censor has a new method of blocking" (2025-06-27, updates to
  2026): https://github.com/net4people/bbs/issues/490
- hyperion-cs dpi-checkers, `ru/tcp-16-20`:
  https://hyperion-cs.github.io/dpi-checkers/ru/tcp-16-20/
- Mediazona, "A comprehensive guide to Russia's internet censorship in 2026" (2026-04-07):
  https://en.zona.media/article/2026/04/07/russian_internet_censorship_2026
- Supabase, Custom Domains: https://supabase.com/docs/guides/platform/custom-domains
- Internal: GOO-1160, GOO-1162, Decision 026 (AWS worker), Decision 031 and its data map.
