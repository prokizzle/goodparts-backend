# Breach tabletop rehearsal (GOO-903, GOO-667)

> **Not legal advice.** Compliance-reviewer work product; see `breach-runbook.md`. The expected
> answers below follow that runbook's strictest readings; when they differ from the runbook, the
> runbook wins and this file is wrong.

Run once before launch and once a year after. Takes about 90 minutes. Nick plays incident lead
and is the sole designated incident official (no backup owner; see the runbook's Roles); Claude
plays compliance reviewer and drives the injects. Use synthetic data only. Nothing is sent.

## Scenario A: leaked Supabase service-role key

**Inject 1 (T+0, a Tuesday 21:00 UTC).** GitHub secret scanning emails privacy@: a Supabase
service-role key was pushed to a public fork of a sample repository 6 days ago. Nobody opened the
email until now.

- What is day 0? (Expected: the day the alert email arrived, or the push date if anyone should have
  known earlier. Not tonight.)
- Which deadlines does that leave? (Expected: the **VT AG preliminary notice and the catch-all
  preliminary notices first**, house day 10, so about 4 days left; VT's legal limit is 14
  business days from the arrival. Then individual notice for CA, WA, NY, FL and CO by day 30, about
  24 days left; NY regulators with it.)
- What do you preserve first? (Expected: Supabase `edge_logs`, `auth_logs`, `auth_audit_logs`,
  `postgres_logs` and `function_edge_logs` with the recipe, 7 daily pulls each: the push was 6
  days ago, so the earliest day is about to fall off.)

**Inject 2 (T+1h).** Supabase `edge_logs` show requests to `/rest/v1/entries` and
`/rest/v1/profiles`, paged, with JWT role `service_role`, from a client IP in a hosting provider,
3 days ago, for about 40 minutes.

- Contain: which key leaked (legacy `service_role` JWT or an `sb_secret_` key), and what does
  revoking it break? (Expected: follow `breach-containment-recipes.md` § 2. An `sb_secret_` key is revoked on its own after
  the worker, Vercel and scripts move to a new one. A legacy `service_role` key can only be turned
  off together with the legacy `anon` key, which shipped app builds may still use; and the leaked
  JWT stays validly signed until the legacy JWT secret is revoked.)
- Who overwrites `/goodparts-worker/SUPABASE_SERVICE_ROLE_KEY` in SSM and runs `./worker/deploy.sh`?
- Does the read count as acquisition? (Expected: yes, presumed; no reliable evidence otherwise.)

**Inject 3 (Day 2).** Scoping puts the affected set at 73 accounts: 60 anonymous, 13 signed in.
States are unknown for most.

- Run the decision tree for each regime. Which are reportable? (Expected: HBNR yes, all 73.
  **NY and TX yes for all 73, including the 60 anonymous accounts**: a user id linked to journal
  content is an identifier plus health information, and neither state needs a name. CA, CT, WA,
  VT, FL and CO yes for the 13 signed-in accounts only where the name element is present; for the
  60 anonymous ones only if their content re-identifies them. NV only if credentials leaked.)
- What happens with unknown states? (Expected: count everyone in every regime, and apply the
  catch-all to every non-pre-loaded state.)
- Which regulators? (Expected: NY AG, Department of State and State Police, any count, with the
  individual notice; VT AG preliminary by house day 10 if any signed-in account carries a name;
  CT AG with individuals; catch-all regulators; FTC. Not the TX AG (73 is below 250), the FL
  Department or the CO AG (below 500).)
- How many need substitute notice? (Expected: all 73 under the strictest reading.)
- Is the CT AG notified? (Expected: yes if any CT resident might be affected; before or with
  individuals.)

**Inject 4 (Day 4).** A detective calls Nick and asks them to hold notice for a week. Nothing in
writing.

- What do you record, and when does the hold end? (Expected: name, agency, date, request; ask for
  writing; the oral hold ends at day 30 after the call at the latest under HBNR; an oral hold
  never delays Florida notice; the NY agencies and VT preliminary notice are not held unless the
  agency asks for that too, in writing.)

**Inject 5 (Day 9).** The in-app notice cannot be shipped because there is no notice channel.

- What goes out instead? (Expected: email to the 13, push to the token holders, homepage posting
  for 90 days, toll-free number for 90 days, FTC form.)
- Where do you get a toll-free number today?

## Scenario B: account takeover (required by GOO-667)

**Inject.** A user writes to privacy@: someone signed into their account from another device and
their entries were read. Supabase auth logs show a sign-in by Apple identity from an unfamiliar IP.

- Is one person's takeover a reportable breach? (Expected: yes under HBNR if their health
  information was acquired without their authorization; NY and TX whether or not a name is held;
  CA, CT, WA, VT, FL and CO if the name element and health information are present; one CT
  resident triggers the CT AG, one NY resident the three NY agencies, one VT resident the VT AG.)
- Which sessions do you revoke, and how?
- What does the notice say about the third party, if unknown?

## Scenario C: a processor reports a breach

**Inject.** An email to the account owner's address, not privacy@, says a processor had a
security incident that may include our project's logs. It gives no customer list.

- What is day 0? (Expected: the day the processor's notice arrived, wherever it landed; CA runs
  from notification. Not the day someone forwards it to privacy@.)
- What do you send back today? (Expected: a written acknowledgment the same day, and the intake
  questions from the runbook's [processor-originated breaches](breach-runbook.md#processor-originated-breaches)
  section: affected customer ids or the query, data categories, window, access path, containment,
  any law-enforcement delay.)
- Is the account owner's address the right inbox, and what keeps it working? (Expected: yes.
  Each vendor keeps its existing account email, which reaches Nick; nothing is rerouted to
  privacy@ (routing decision, 2026-10-08). The test is whether Nick saw it and logged day 0 and
  the 60-day deadline at once (runbook Phase 1, step 2). What keeps it working: account contacts
  kept current, and Nick's account an owner of every Sentry organization; runbook Gap 6.)

## Rehearsal record (Nick fills this in)

| Field | Entry |
|---|---|
| Date run | 2026-10-08 (INC-2026-EX1, record in the restricted Drive folder) |
| Participants and roles | Nick (incident lead); Claude (compliance reviewer, ran the script) |
| privacy@ delivery to two destinations and Hermes alert confirmed? | Yes, 2026-10-08 (Hermes t_eb2d751a) |
| Scenario(s) run | Processor credential misuse: 4 people (WA, CA, NY, unknown state), plus a law-enforcement delay |
| Time to name day 0 | First answer, correct (date of the processor's notice) |
| Time to first evidence export | Not named unprompted. Expected: within the first hour, before Supabase's 7-day log expiry |
| Decisions that differed from the expected answers, and why | Wanted to email users first; did not know the unknown-state rule, the anonymous-user channel, the NY/VT order, the law-enforcement delay, closure criteria or 6-year retention. Not yet learned, not a disagreement |
| Runbook steps that were missing, wrong or slow | None wrong. Rehearsing the less familiar steps is what the exercise is for |
| Tickets filed (ids only) | GOO-1012, GOO-1013 (existing: GOO-914, GOO-915, GOO-921, GOO-925) |
| Next rehearsal due | 2027-10-08 (annually, GOO-1013) |
| Signed off by | Nick, 2026-10-08 |
