# Breach-notification runbook (GOO-903)

> **Not legal advice.** Feeling Mindful Labs LLC has no counsel. This runbook is a
> compliance-reviewer work product written under the role split Nick accepted: Claude checks the
> statutes and builds the procedure, and Nick decides and signs. Wherever a provision can be read
> more than one way, the runbook follows the **strictest** reading. Statute text was last checked
> against primary sources on **2026-10-01**. Re-check every citation in the deadline table at
> incident time and at least once a year, because California changed its deadline effective
> 2026-01-01 and other states may follow. Nine states are pre-loaded (NV, CT, WA, CA, NY, VT, TX,
> FL, CO); every other jurisdiction runs on a stricter-than-statute catch-all until it is
> researched (see [Scope](#which-states-are-pre-loaded-and-the-catch-all-for-the-rest)).

Companion files:

- `context/compliance/incident-record-template.md`: the restricted incident record.
- `context/compliance/breach-notice-templates.md`: the notice texts.
- `context/compliance/breach-containment-recipes.md`: the evidence export and the Supabase
  key-compromise procedure, with every project id, region and account.
- `context/compliance/breach-tabletop.md`: the rehearsal script.

Related records: `apps/goodparts-web/GOO-654-LAUNCH.md` ("HBNR incident procedure", which this
runbook supersedes for everything except the session-revocation steps under GOO-686),
`apps/goodparts-web/context/decisions/009-regulated-data-classification.md`,
`backend/context/decisions/021-phone-otp-login-shared-identity.md` (Q4: plan as if all four apps
are PHR vendors), GOO-667 (provider notices and rehearsal), GOO-671 (historical egress).

## Scope

All four apps share one company, one Supabase identity and, for Simple Rituals and parts of
BecomingOne, the Firebase project `goodparts-prod`. This runbook covers all of them:

| App | Data that matters here |
|---|---|
| GoodParts | Journal text, audio, transcripts, parts, insights, mood, account identifiers, auth credentials and tokens |
| BecomingOne, Shanks Awareness Training | Listening history, account identifiers, tokens. A token from either app that can read GoodParts data is a GoodParts exposure (decision 021, line 98) |
| Simple Rituals | Ritual history in Firestore, Firebase anonymous or Apple identity |

The regimes this runbook is built for:

| Regime | Citation | Why it applies (strictest reading) |
|---|---|---|
| FTC Health Breach Notification Rule (HBNR) | 16 CFR Part 318, as amended 89 FR 47054 (2024) | A mood, mental-health or meditation app provides "health care services or supplies" (§ 318.2), so we are a vendor of personal health records |
| Nevada | NRS 603A.220 | Any business entity that handles personal information of NV residents |
| Connecticut | CGS 36a-701b | Anyone who owns, licenses or maintains CT residents' personal information |
| Washington | RCW 19.255.010 | Conducts business in WA (the app is offered there) |
| California | Cal. Civ. Code 1798.82 | Conducts business in CA |
| WA My Health My Data Act | RCW 19.373 | No breach-notice section. Security duty only (19.373.050); breach notice for WA residents runs through RCW 19.255 |
| NV consumer health data | NRS 603A.400 to 603A.550 | No breach-notice section. Breach notice for NV residents runs through NRS 603A.220 |
| New York | GBL 899-aa | Any person or business that owns or licenses NY residents' private information. **No name needed**: an identifier plus "medical information" ("mental or physical condition") is private information (899-aa(1)(a), (1)(b)(i)(6)). Trigger is access **or** acquisition |
| Vermont | 9 V.S.A. 2430, 2435 | Any data collector. "Health records or records of a wellness program or similar program of health promotion" (2430(10)(A)(vii)(I)) read strictly covers a meditation or mental-wellness app. **AG preliminary notice within 14 business days** |
| Texas | Tex. Bus. & Com. Code 521.002, 521.053 | Anyone doing business in TX. **No name needed**: "information that identifies an individual and relates to ... the physical or mental health or condition" is sensitive personal information (521.002(a)(2)(B)) |
| Florida | Fla. Stat. 501.171 | Any commercial entity that holds Floridians' personal information. Trigger is unauthorized **access** alone (501.171(1)(a)) |
| Colorado | C.R.S. 6-1-716 | Any covered entity holding Coloradans' personal information. "Medical information" here is narrower (treatment or diagnosis by a professional, 6-1-716(1)(e)); credentials always count |

HBNR does not displace state law. It preempts only contrary state law (§ 318.1(b), 42 U.S.C.
17951), so every state clock runs in parallel with the federal one. **Residents of any other state
trigger that state's own statute.**

### Which states are pre-loaded, and the catch-all for the rest

Most of our users are anonymous and their state is unknown, and Phase 3 counts an unknown-state
person in **every** state. So every incident touches every state's statute. Researching 50 statutes
during an incident would run past the shortest clocks (Vermont's 14 business days; New York's
regulator notice at any count; Texas, Florida and Colorado regulators at 30 days). The runbook
therefore splits the states in two:

1. **Pre-loaded (nine):** NV, CT, WA, CA, NY, VT, TX, FL, CO. Each has a decision tree, deadline
   rows, a recipient row and a template. Chosen because each has one of: a health or medical
   element (CT, WA, CA, NY, VT, TX, FL, CO), a name-free trigger (NY, TX), an access-only trigger
   (CT, NY, FL), a 30-day or shorter clock (WA, CA, NY, VT, TX, FL, CO), or a regulator notice at
   a low or zero count (CT, NY, VT, TX). NV is kept because the earlier analysis (decision 021)
   named it.
2. **Every other state, territory and DC: the catch-all rule.** Without researching the statute,
   treat each one as if it requires: a **preliminary notice to its Attorney General** (or the
   regulator its statute names) **by day 10**, giving the breach date, the discovery date and a
   short description (the Vermont model); individual notice by **day 30**; a copy of the
   individual notice to the same regulator **one business day before** the individuals, at **any**
   count; notice to the three nationwide consumer reporting agencies once **more than 500**
   people are notified in total; and the combined template. On timing and thresholds this is at least as strict as every
   statute checked here, so it can be applied on day 0 with no research. The research for those
   states then only looks for a content rule that conflicts with the template or a clock shorter
   than day 10; finish it before day 10 and record the result.

The catch-all is not a substitute for the statute. Completing the remaining jurisdictions before
launch is [Gap 12](#gaps).

**Owner decision (sign before launch):** I accept that the nine states above are pre-loaded, that
every other jurisdiction is handled by the catch-all rule until the research in Gap 12 is done,
and that the catch-all may notify regulators who would not strictly need it.
Signed: ______________________ (Nick Prokesch)   Date: ____________

## Roles

| Role | Who | Duties |
|---|---|---|
| Incident lead and sole designated incident official | **Nick Prokesch** (confirmed owner, 2026-09-19; sole official, 2026-10-08) | Declares the incident, owns the clock, decides reportability, signs and sends every notice |
| Designated official for provider notices (§ 318.3(b)) | privacy@feelingmindful.com, read by Nick | Receives and acknowledges processor breach notices. The vendor notices name privacy@ as the designated contact |
| Compliance reviewer | Claude (not counsel) | Drafts determinations, clocks and notices from this runbook; never sends anything and never decides |
| privacy@ monitor | Hermes (maintenance-phase), read-only, Hermes task t_eb2d751a | Watches privacy@ and alerts Nick on any vendor, breach or legal notice. Never replies, sends or decides |

**Continuity instead of a backup person (Nick, 2026-10-08).** Feeling Mindful is a company of one,
so Nick is the sole designated incident official and there is no backup owner. Neither HBNR
(16 CFR Part 318) nor Washington's MHMD requires a second person (GOO-667 amendment). The risk this
replaces is a vendor's breach notice going unread while the 60-day clock runs. Three controls
cover it:

1. **privacy@ cannot go unread.** It must deliver to at least two destinations Nick controls.
   Verified 2026-10-08 (Hermes task t_eb2d751a): privacy@ is an alias on nick@feelingmindful.com
   and a filter forwards it to nick@prokes.ch. A synthetic test mail reached both.
2. **privacy@ is watched.** Hermes monitors privacy@ read-only every 5 minutes and alerts Nick on
   Telegram on any vendor, breach or legal notice (watch d8fd2861ef55, live since 2026-10-08).
3. **The deadline is tracked in writing.** Day 0 and the 60-day outer deadline go into the
   incident record the moment the incident is logged ([Phase 1](#phase-1-detect), step 2).

Vendors keep their existing account email for notices; every one of them reaches Nick, so
nothing is rerouted to privacy@ (routing decision, Nick, 2026-10-08).

Revisit when a second person joins: name them as backup and add them to privacy@.

## Day 0

Day 0 is the **earliest** of:

- the day anyone working for the company, other than the person committing the breach, knew **or
  reasonably should have known** of it (HBNR § 318.3(c), knowledge imputed from any employee,
  officer or agent);
- the day a processor or other third party notified us (Cal. Civ. Code 1798.82(a)(2)(A) runs from
  "discovery or notification").

An alert that sat unread in Sentry, an email to privacy@ or a vendor status page that named our
account all start the clock on the day they arrived, not the day someone read them. Record day 0
in UTC with the source that fixes it.

Texas, Florida and Colorado run their clocks from the day the business "determines" that a breach
occurred (521.053(b), (i); 501.171(3)(a), (4)(a): "determination of the breach or reason to believe
a breach occurred"; 6-1-716(2)(a)). Strictest reading: that is day 0 too. Do not start a later
"determination" clock after scoping.

## Phase 1: Detect

Signals that open an incident (open one on any of them; closing a non-incident is cheap):

- A secret appears anywhere it should not: a commit, a log, a screenshot, a support email, a
  vendor's leaked-credential scan (GitHub secret scanning, Supabase key alerts).
- A processor's breach or security notice, including a status-page notice naming our project.
- Unexpected reads in Supabase logs (postgrest or auth spikes, service-role use from an unknown
  origin), unexpected admin activity in GCP `_Required` audit logs or AWS CloudTrail.
- A user report of seeing someone else's data, an account they did not create, or a takeover
  (recycled phone number, SIM swap, cross-app token read, number claimed without a code).
- A data flow found in code review that sent health-related data to a recipient the user did not
  authorize. Under HBNR an **unauthorized disclosure** is a breach of security, not only a hack
  (§ 318.2, "breach of security", as amended 2024).

First hour, in order:

1. Open a new incident record from `incident-record-template.md` **in the restricted incident
   store** (not in this repository, not in Linear, not in Slack). Linear may hold one ticket that
   says only "incident ID, see restricted record".
2. Write down day 0 (UTC) and its source, and the date of the 60-day outer deadline (day 0 plus
   60 days), at the moment the incident is logged. This written record is what keeps the clock
   from depending on any one person's memory ([Roles](#roles)).
3. Start the clock table (copy the [deadline table](#deadline-table) into the record with real
   dates).
4. Go to Phase 2 at once. Evidence preservation (Phase 2, step 1) cannot wait for scoping.

## Phase 2: Contain

1. **Preserve evidence first** where retention is short. Supabase keeps logs for 7 days and each
   query covers at most 24 hours, so this is 7 or more pulls per log source. Run the copy-paste
   recipe in `breach-containment-recipes.md` § 1 on day 0. It also lists every project id, region
   and account, so nothing has to be looked up.
2. Stop the unauthorized path: revoke the exposed secret, disable the route or feature, remove the
   recipient's access, or turn off the SDK. **For any Supabase key or the JWT secret, follow
   `breach-containment-recipes.md` § 2.** Rotating the wrong thing there breaks every shipped app
   and signs users out, so do not improvise it.
   - **Worker.** Since GOO-945 (2026-10-07) the GoodParts worker runs on one EC2 instance in AWS
     account 063331380238 (us-east-1, CloudFormation stack `goodparts-worker`), not on Cloud Run.
     To stop it consuming queues, open an SSM Session Manager session on the host and run
     `systemctl stop goodparts-worker.service`, or stop the instance. The deploy role grants
     `ssm:SendCommand` but not Session Manager sessions, so an administrator opens the session; the
     deploy role can still stop the instance, or send the command with `AWS-RunShellScript` the
     way `aws/deploy.mjs` does. There is no SSH ingress. An HTTP traffic change never stops a
     queue consumer. The unit is enabled, so a reboot, an instance start or a new release with
     `./worker/deploy.sh` starts the consumer again. Keep it stopped until containment is over,
     and release only when you mean to resume processing.
   - **Worker secrets** are SecureString parameters under `/goodparts-worker/` in SSM Parameter
     Store. The host reads them only at activation, so after you rotate one, release again with
     `./worker/deploy.sh` from `backend/`. Copy the worker's Docker logs through SSM Session
     Manager first. A release, including a rollback with `--image`, removes the old
     `goodparts-worker` container, and its logs go with it.
   - **Worker roles.** Deploys use the `GoodPartsWorkerDeploy` role (profile
     `goodparts-worker-deploy`). It can write `/goodparts-worker/*` parameters, run commands on the
     host and stop or start the instance. Through `ssm:SendCommand` it acts as the host role, which
     carries `GoodPartsWorkerSsmCore`, `GoodPartsBedrockInvoke` and `GoodPartsWorkerRuntime`. If a
     deploy credential leaks, treat Bedrock and the worker's parameters as reachable. The old
     federated role `goodparts-worker-bedrock` is deleted (GOO-947).
   - **Cloud Run.** The worker's Cloud Run service `goodparts-worker` in `goodparts-prod`
     (us-central1), and the request-only relay it ran after cutover, are deleted (GOO-947).
     Nothing on Cloud Run can stop or roll back the worker.
3. Revoke sessions when accounts or tokens are exposed. Follow the global sign-out and refresh-token
   revocation steps in `GOO-654-LAUNCH.md` (GOO-686 section). An issued access token stays valid
   until it expires (up to 3600 seconds). If the risk cannot wait an hour, revoke the signing key
   that issued it, following `breach-containment-recipes.md` § 2(c); never by rotating the legacy
   JWT secret on its own.
4. Do not copy journal content, audio or transcripts into the incident record, tickets, chat or
   email while containing. Describe data by category and count only.
5. Log every containment action with its UTC time in the incident record.

## Phase 3: Assess

Answer these and record the evidence for each answer:

1. **What data** was exposed? List categories (account email, name from Apple or Google, phone,
   journal text, audio, transcripts, parts, insights, mood, prompts, credentials, tokens, date of
   birth, location). Never list content.
2. **Was it unsecured?** Data counts as secured only if it was encrypted to a NIST-grade standard
   **and** the key was not exposed. A leaked service-role key, database password or JWT secret makes
   everything that key could read unsecured. TLS in transit does not secure data delivered to an
   unauthorized recipient.
3. **Was it acquired?** Under HBNR, unauthorized access is **presumed** to be acquisition unless we
   hold reliable evidence that it was not and could not reasonably have been (§ 318.2). Connecticut,
   New York and Florida need only **access** (36a-701b(a)(1); 899-aa(1)(c), (2); 501.171(1)(a)).
   Default answer: yes.
4. **Whose data?** Build the affected list by user id from logs and tables, then join to contact
   channel and state of residence (see [Notice channels](#notice-channels-by-user-type)). Where
   residence is unknown, count the person in **every** state whose law could apply, and in the
   HBNR count.
5. **Counts** for the thresholds: total affected people (HBNR FTC 500), residents per state (HBNR
   media 500; WA AG over 500; CA AG over 500; FL Department of Legal Affairs 500; CO AG 500; TX AG
   250; NY regulators, VT AG and CT AG at **any** count; consumer reporting agencies: NV, VT, FL
   and CO over 1,000, NY over 5,000, TX over 10,000), people with insufficient contact information
   (HBNR substitute notice at 10).
6. **Who received it?** Name the third party if known (§ 318.6(a) requires it unless naming them
   poses a risk).

## Phase 4: Decide (decision tree)

Run the tree once per regime and record each answer with its reasoning. A "yes" anywhere means
notify under that regime. Risk-of-harm exceptions exist in CT and WA, but this runbook does not
rely on them for health content or credentials; record the analysis anyway.

### HBNR (16 CFR Part 318)

```
Is the data "PHR identifiable health information" (relates to physical or mental health,
identifies or could identify the person, includes what the person provided)?   § 318.2
├─ no  → not an HBNR breach (record why)
└─ yes → Was it unsecured (not encrypted per HHS guidance, or key exposed)?        § 318.2
         ├─ no  → not an HBNR breach (record the encryption evidence)
         └─ yes → Was it acquired without the individual's authorization, including an
                  unauthorized disclosure to an SDK, vendor or recipient? Access is presumed
                  to be acquisition.                                             § 318.2
                  ├─ no, with reliable evidence → not a breach (keep the evidence)
                  └─ yes → REPORTABLE: individuals, FTC, media at 500+ in one state  § 318.3
```

### Nevada (NRS 603A.220)

```
Name (first name or initial + last name) plus SSN, licence/ID number, account or card number with
code, medical ID or health insurance ID — OR — username/email plus password or security Q&A?
                                                                          NRS 603A.040(1)
├─ no  → not NV-reportable. Journal or mood data alone is NOT an NV element.
└─ yes → Unencrypted, or key exposed (strictest reading)?                NRS 603A.220(1), 603A.215
         └─ yes → Unauthorized acquisition that materially compromises security?  NRS 603A.020
                  └─ yes → REPORTABLE to NV residents; CRAs if > 1,000 notified at one time
```

Verify NRS 603A.040(2) (exclusions) on the official page before relying on it; it was not
captured on 2026-10-01.

### Connecticut (CGS 36a-701b)

```
Name plus any of: SSN, TIN, IRS IP PIN, government ID, card number, account number + code,
"medical information regarding an individual's medical history, mental or physical condition..."
(journal or mood content counts on the strictest reading), health insurance ID, biometric used to
authenticate, precise geolocation — OR — username/email plus password or security Q&A?
                                                                          36a-701b(a)(2)
├─ no  → not CT-reportable
└─ yes → Unauthorized ACCESS or acquisition, not rendered unreadable by encryption (key not
         exposed)?                                                        36a-701b(a)(1)
         └─ yes → REPORTABLE to CT residents AND the CT Attorney General (no threshold)
```

### Washington (RCW 19.255)

```
Name plus any of: SSN, licence/ID, financial access info, full date of birth, private signing or authentication key,
student/military/passport number, health insurance number, "any information about a consumer's
medical history or mental or physical condition", biometric — OR — username/email plus password
or security Q&A — OR — any of those elements without a name where it would enable identity theft?
                                                                          19.255.005(2)
├─ no  → not WA-reportable
└─ yes → Not secured, or the key or means to decipher was acquired?       19.255.005(3), .010(1)
         └─ yes → REPORTABLE to WA residents; WA AG if > 500 WA residents
```

### California (Civ. Code 1798.82)

```
Name plus any of: SSN, government ID, account/card + code, "medical information" (includes mental
condition, (i)(2)), health insurance information, biometric used to authenticate, ALPR data,
genetic data — OR — username/email plus password or security Q&A?         1798.82(h)
├─ no  → not CA-reportable
└─ yes → Unencrypted, or encrypted with the key or credential also acquired?  1798.82(a)(1), (k)
         └─ yes → REPORTABLE to CA residents; CA AG sample if > 500 CA residents
```

### New York (GBL 899-aa): identifier, not name

```
Any information that can identify the person "because of name, number, personal mark, or other
identifier" (a user id, email, push token or device id linked to the record counts)   899-aa(1)(a)
PLUS "medical information ... any information regarding an individual's medical history, mental
or physical condition" (journal, mood, parts, insights, transcripts, meditation history)
                                                                   899-aa(1)(b)(i)(6)
— OR — name/number/identifier plus SSN, licence, account number with code, biometric,
health insurance information — OR — username/email plus password or security Q&A
                                                                   899-aa(1)(b)(i)-(ii)
├─ no  → not NY-reportable
└─ yes → Not encrypted, or encrypted with a key also accessed or acquired?   899-aa(1)(b)
         └─ yes → Accessed OR acquired without valid authorization (or reasonably believed)?
                                                                   899-aa(1)(c), (2)
                  └─ yes → REPORTABLE to NY residents by day 30, AND to the NY Attorney General,
                           Department of State and Division of State Police at ANY count;
                           CRAs if > 5,000 NY residents                899-aa(2), (8)(a), (8)(b)
```

An anonymous account qualifies: its user id is an identifier and its journal is medical
information. 899-aa(2)(a) lets a business skip notice for an inadvertent disclosure by an
authorized person that is unlikely to cause harm; this runbook does not rely on it.

### Texas (Bus. & Com. Code 521.053): identifier, not name

```
Name + SSN, licence/government ID, or account/card + code                    521.002(a)(2)(A)
— OR — "information that identifies an individual and relates to (i) the physical or mental
health or condition of the individual; (ii) the provision of health care to the individual"
(no name needed: a user id or email linked to journal or mood data counts)  521.002(a)(2)(B)
├─ no  → not TX-reportable
└─ yes → Unauthorized ACQUISITION (encrypted data counts if the key was also taken)?  521.053(a)
         └─ yes → REPORTABLE to the individuals by day 60; TX AG by day 30 if ≥ 250 Texans;
                  CRAs if > 10,000 notified at one time         521.053(b), (i), (h)
```

Strictest reading of "acquisition": the HBNR presumption applies, so access counts.

### Vermont (9 V.S.A. 2435)

```
First name or initial + last name plus any of: SSN, government ID, financial account data,
biometric, genetic, "health records or records of a wellness program or similar program of
health promotion or disease prevention" (strictest reading: our journal and meditation data),
health insurance number                                                     2430(10)(A)
— OR — login credentials (username or email + password or security answer)  2430(9)
├─ no  → not VT-reportable
└─ yes → Unauthorized acquisition, or reasonable belief of it?              2430(13)(A)
         └─ yes → VT AG PRELIMINARY notice within 14 business days of discovery, or before
                  consumer notice if that comes first; consumers by day 45; AG gets the count
                  and a copy of the consumer notice when consumers are told; CRAs if > 1,000
                                                          2435(b)(1), (b)(3)(B)-(C), (c)
```

The 2435(d) "misuse not reasonably possible" exception needs a written explanation filed with
the AG; this runbook does not rely on it for health data or credentials. 2435(e) (deemed
compliance through the HIPAA breach rule) applies only to HIPAA-regulated data collectors; we are
not one.

### Florida (Fla. Stat. 501.171)

```
First name or initial + last name plus any of: SSN, government ID, account + code, "any
information regarding an individual's medical history, mental or physical condition", health
insurance ID, biometric, geolocation                                       501.171(1)(g)1.a.
— OR — username or email + password or security Q&A                        501.171(1)(g)1.b.
├─ no  → not FL-reportable
└─ yes → Unauthorized ACCESS (acquisition not needed)?                     501.171(1)(a)
         └─ yes → REPORTABLE to FL individuals by day 30; Department of Legal Affairs by
                  day 30 if ≥ 500 Floridians; CRAs if > 1,000          501.171(4)(a), (3)(a), (5)
```

A no-harm determination (501.171(4)(c)) needs consultation with law enforcement, must be written
down, kept 5 years and sent to the Department within 30 days. This runbook does not rely on it
for health data; if one is ever made, those three steps are mandatory.

### Colorado (C.R.S. 6-1-716)

```
First name or initial + last name plus any of: SSN, student/military/passport ID, licence or
ID card, "medical information" (treatment or diagnosis by a health-care professional, (1)(e);
strictest reading: anything in a journal that records a diagnosis or treatment), health
insurance ID, biometric — OR — username or email + password or security Q&A   6-1-716(1)(g)
├─ no  → not CO-reportable
└─ yes → Unauthorized acquisition of unencrypted data (or key also taken)?   6-1-716(1)(h)
         └─ yes → REPORTABLE to CO residents by day 30 unless an investigation shows misuse
                  has not occurred and is not reasonably likely; CO AG by day 30 if ≥ 500;
                  CRAs if > 1,000                            6-1-716(2)(a), (2)(f), (2)(d)
```

**The name element.** It applies to NV, CT, WA, CA, VT, FL and CO. **New York and Texas need no
name** (see their trees). Strictest reading for the others: treat the name as present if any of
these are true: we hold a name from Apple or Google sign-in; the email address reveals the name;
the person's name appears in their journal text; or the leaked fields let someone re-identify
them.

**Credentials.** Leaked password hashes count as a credential breach unless shown unusable. Treat
session and refresh tokens as credential-equivalent. A breach of journal content plus credentials
is **not** credential-only, so the full notice is required (no credential-only shortcut).

## Deadline table

Day 0 = discovery as defined [above](#day-0). Calendar days.

| Regime | Recipient | Trigger | Legal deadline | House deadline | Citation |
|---|---|---|---|---|---|
| **House rule: regulators first** | VT AG preliminary notice, and the catch-all preliminary notice for every non-pre-loaded state | Any possibly reportable breach | | **Day 10** (always inside 14 business days) and never after any consumer notice | 9 V.S.A. 2435(b)(3)(B)(i): 14 business days or the consumer notice, "whichever is sooner". The shortest clock in the runbook |
| **House rule: individuals** | All individuals, all regimes | Any reportable breach | | **Day 30 at the latest, earlier if the facts are in** | 30-day individual clocks: CA, WA, NY, FL, CO |
| HBNR | Individuals | Any | Without unreasonable delay, **≤ 60 days** | Day 30 | 16 CFR 318.4(a), https://www.ecfr.gov/current/title-16/section-318.4 |
| HBNR | FTC | ≥ 500 people in total | **Contemporaneously** with individual notice | Same day as individuals | 16 CFR 318.4(b), 318.5(c) |
| HBNR | FTC | < 500 people in total | Annual log, ≤ 60 days after year end (about March 1) | **Same day as individuals** (annual log as fallback only) | 16 CFR 318.4(b), 318.5(c) |
| HBNR | Prominent media in a state | ≥ 500 residents of that state | Without unreasonable delay, ≤ 60 days | Same day as individuals | 16 CFR 318.3(a)(3), 318.4(a), 318.5(b) |
| HBNR | Substitute notice | Contact info insufficient for ≥ 10 people | With individual notice; posting 90 days; toll-free number 90 days | Same day as individuals | 16 CFR 318.5(a)(2), https://www.ecfr.gov/current/title-16/section-318.5 |
| NV | Individuals | Any NV resident | Most expedient time possible, without unreasonable delay (no fixed number) | Day 30 | NRS 603A.220(1), https://www.leg.state.nv.us/nrs/NRS-603A.html#NRS603ASec220 |
| NV | Each nationwide consumer reporting agency | > 1,000 people notified at one time | Without unreasonable delay | Same day as individuals | NRS 603A.220(6) |
| CT | Individuals | Any CT resident | Without unreasonable delay, **≤ 60 days** | Day 30 | CGS 36a-701b(b)(1), https://www.cga.ct.gov/current/pub/chap_669.htm#sec_36a-701b |
| CT | Attorney General | **Any** CT resident (no threshold) | **No later than** the residents' notice | Before or with individuals | CGS 36a-701b(b)(2)(A) |
| CT | Late-found residents | Found after day 60 | As expediently as possible | Immediately | CGS 36a-701b(b)(1) |
| WA | Individuals | Any WA resident | Most expedient, **≤ 30 days** | Day 30 | RCW 19.255.010(8), https://app.leg.wa.gov/RCW/default.aspx?cite=19.255.010 |
| WA | Attorney General | > 500 WA residents | **≤ 30 days** after discovery; update when facts change | Day 30 at the latest | RCW 19.255.010(7) |
| CA | Individuals | Any CA resident | **≤ 30 days** of discovery or notification | Day 30 | Civ. Code 1798.82(a)(2)(A) (Stats. 2025 ch. 319, SB 446, eff. 2026-01-01), https://leginfo.legislature.ca.gov/faces/codes_displaySection.xhtml?lawCode=CIV&sectionNum=1798.82 |
| CA | Attorney General (sample copy) | > 500 CA residents | ≤ 15 days **after** notifying consumers | Same day as individuals | Civ. Code 1798.82(f) |
| NY | Individuals | Any NY resident | Most expedient, **≤ 30 days** after discovery; only a law-enforcement delay extends it (no scope delay) | Day 30 | GBL 899-aa(2), https://www.nysenate.gov/legislation/laws/GBS/899-AA |
| NY | Attorney General, Department of State, Division of State Police | **Any** NY resident notified (no threshold) | "Without delaying notice to affected New York residents"; each gets timing, content, distribution, approximate count and a copy of the notice template | **Same day as individuals, sent first** | GBL 899-aa(8)(a) |
| NY | Consumer reporting agencies | > 5,000 NY residents at one time | Without delaying resident notice | Same day as individuals | GBL 899-aa(8)(b) |
| VT | Attorney General: **preliminary notice** (breach date, discovery date, preliminary description) | Any VT resident | **14 business days** after discovery, or when consumers are notified, **whichever is sooner** | **Day 10** | 9 V.S.A. 2435(b)(3)(B)(i), https://legislature.vermont.gov/statutes/section/09/062/02435 |
| VT | Individuals | Any VT resident | Most expedient, **≤ 45 days** | Day 30 | 9 V.S.A. 2435(b)(1) |
| VT | Attorney General: count and copy of the consumer notice | With consumer notice | When consumers are notified | Same day as individuals | 9 V.S.A. 2435(b)(3)(C) |
| VT | Consumer reporting agencies | > 1,000 consumers at one time | Without unreasonable delay | Same day as individuals | 9 V.S.A. 2435(c) |
| TX | Individuals | Any affected individual | Without unreasonable delay, **≤ 60 days** after determining the breach | Day 30 | Bus. & Com. Code 521.053(b), https://statutes.capitol.texas.gov/Docs/BC/htm/BC.521.htm |
| TX | Attorney General (electronic form) | **≥ 250** TX residents | As soon as practicable, **≤ 30 days** after determining the breach | Day 30 at the latest | 521.053(i) as amended by SB 768 (2023), https://capitol.texas.gov/tlodocs/88R/billtext/html/SB00768F.htm; https://www.texasattorneygeneral.gov/consumer-protection/data-breach-reporting |
| TX | Consumer reporting agencies | > 10,000 at one time | Without unreasonable delay | Same day as individuals | 521.053(h) |
| FL | Individuals | Any FL resident | As expeditiously as practicable, **≤ 30 days** after determination or reason to believe | Day 30 | Fla. Stat. 501.171(4)(a), http://www.leg.state.fl.us/statutes/index.cfm?App_mode=Display_Statute&URL=0500-0599/0501/Sections/0501.171.html |
| FL | Department of Legal Affairs | **≥ 500** FL residents | **≤ 30 days**; 15 more days for the individual notice only on written good cause filed within the 30 days | Day 30 at the latest | 501.171(3)(a) |
| FL | Department of Legal Affairs: no-harm determination | Only if a no-harm determination is made (not used here) | Written, kept 5 years, sent **≤ 30 days** after the determination | | 501.171(4)(c) |
| FL | Consumer reporting agencies | > 1,000 at one time | Without unreasonable delay | Same day as individuals | 501.171(5) |
| CO | Individuals | Any CO resident | Most expedient, **≤ 30 days** after determining a breach occurred | Day 30 | C.R.S. 6-1-716(2)(a), https://leg.colorado.gov/sites/default/files/images/olls/crs2024-title-06.pdf |
| CO | Attorney General | **≥ 500** CO residents | **≤ 30 days** after determination | Day 30 at the latest | 6-1-716(2)(f); form at https://coag.gov/data-breach-notification-report-form |
| CO | Consumer reporting agencies | > 1,000 at one time | Without unreasonable delay | Same day as individuals | 6-1-716(2)(d) |
| Processor → us | Feeling Mindful | Processor discovers breach of our data | NV, WA, CA, VT: "immediately"; NY: immediately and ≤ 30 days; FL: ≤ 10 days; HBNR service provider: ≤ 60 days | Contract target: 72 hours | NRS 603A.220(2); RCW 19.255.010(2); Civ. Code 1798.82(b); 9 V.S.A. 2435(b)(2); GBL 899-aa(3); Fla. Stat. 501.171(6)(a); 16 CFR 318.3(b), 318.4(a) |
| Every other state, territory and DC | Regulator, then individuals | Any resident, or any unknown-state person | Per statute | **Catch-all:** regulator preliminary notice day 10; regulator copy one business day before individuals; individuals day 30 | [Catch-all rule](#which-states-are-pre-loaded-and-the-catch-all-for-the-rest) |

Notes:

- 60 days is an outer limit, not a safe harbor. FTC guidance: if the facts are gathered within 30
  days, waiting until day 60 is unreasonable
  (https://www.ftc.gov/business-guidance/resources/complying-ftcs-health-breach-notification-rule-0).
- We carry the burden of proving every notice was timely, including evidence for any delay
  (16 CFR 318.4(c)). Record why each day passed.
- The only permitted reasons to go past day 30 are a law-enforcement delay (below) or, in NV, WA,
  CA, VT, TX and CO, the time needed to "determine the scope of the breach and restore the
  reasonable integrity of the data system". CT and **NY** allow only the law-enforcement delay.
  FL folds scoping into its 30 days and allows 15 more only on written good cause to the
  Department. Because unknown-state people are counted in NY, the scope reason in practice never
  moves anything past day 30. It must be written down day by day in any case.
- No law-enforcement delay ever postpones a regulator notice that does not depend on the
  individual notice: the NY agencies, the VT AG preliminary notice ("consistent with the
  legitimate needs of the law enforcement agency" applies, so record the agency's position), the
  TX AG and the FL Department. If law enforcement asks for those to wait too, get it in writing
  and record it.
- Notice may go out in more than one mailing as facts arrive (16 CFR 318.5(a)(1)). Do not wait for
  a complete picture to send the first notice.
- Civil penalty exposure under HBNR: up to $53,088 per violation for penalties assessed after
  2025-01-17 (16 CFR 1.98(d), https://www.ecfr.gov/current/title-16/section-1.98). Check § 1.98
  again at incident time.

## Law-enforcement delay

Every pre-loaded regime allows a delay only when law enforcement asks for it:

| Regime | Rule | Citation |
|---|---|---|
| HBNR | Delay if an official determines notice "would impede a criminal investigation or cause damage to national security". A **written** statement delays for the period it states. An **oral** statement must be documented with the official's identity, and the delay ends **30 days** after the oral statement unless a written statement arrives in that time | 16 CFR 318.4(d), applying 45 CFR 164.528(a)(2), https://www.ecfr.gov/current/title-45/section-164.528 |
| NV | Consistent with the legitimate needs of law enforcement; notify once it determines notice will not compromise the investigation | NRS 603A.220(1), (3) |
| CT | Only if law enforcement **requests** the delay; notify after it says notice will not compromise the investigation | CGS 36a-701b(d) |
| WA | At the request of law enforcement | RCW 19.255.010(3) |
| CA | When law enforcement determines notice will impede a criminal investigation; notify "promptly" once cleared, and say in the notice that it was delayed | Civ. Code 1798.82(c), (d)(2)(D) |
| NY | "Except for the legitimate needs of law enforcement"; notice after law enforcement determines it will not compromise the investigation | GBL 899-aa(2), (4) |
| VT | On request of a law-enforcement agency. An oral request must be documented **contemporaneously in writing** with the officer's name and agency; notify without unreasonable delay once the agency withdraws the request in writing | 9 V.S.A. 2435(b)(4)(A) |
| TX | If a law-enforcement agency determines notice will impede a criminal investigation; notify once it says notice will not compromise it | Bus. & Com. Code 521.053(d) |
| FL | Only on the agency's **written** request, for a specified period; extended or revoked only in writing | Fla. Stat. 501.171(4)(b) |
| CO | Consistent with the legitimate needs of law enforcement | C.R.S. 6-1-716(2)(a), (2)(c) |

Procedure:

1. Ask for the request **in writing**, naming the agency, the official, the reason and the period.
2. If only oral: record the date, the official's name, badge or title, agency and what was said in
   the incident record the same day. The delay ends on day 30 after that conversation unless the
   written statement arrives. **An oral request never delays Florida notice** (501.171(4)(b) needs
   a written request).
3. A delay request does not stop evidence preservation, containment, regulator-ready drafting or
   processor notices. Keep everything ready to send the day the delay ends.
4. The CA notice must say whether notice was delayed for law enforcement.

## Recipients and thresholds

| Recipient | When | How | Content |
|---|---|---|---|
| Affected individuals | Every reportable breach, every regime | See [Notice channels](#notice-channels-by-user-type) | Individual notice template |
| FTC | Every HBNR breach. House rule: file with the individual notice, whatever the count | Online form, https://www.ftc.gov/business-guidance/health-breach-form (16 CFR 318.5(c)) | Form fields; keep a copy |
| CT Attorney General | Any CT resident affected | Online form linked from https://portal.ct.gov/ag/sections/privacy/reporting-a-data-breach; updates to ag.breach@ct.gov quoting the PR# case number | CT AG template |
| WA Attorney General | > 500 WA residents | Submission route on https://www.atg.wa.gov/washington-s-data-breach-notification-laws (verify the current form at incident time) | WA AG template: count, data types, exposure window with breach and discovery dates, containment summary, one sample notice without PII |
| CA Attorney General | > 500 CA residents | Online form, https://oag.ca.gov/ecrime/databreach/report-a-breach | One sample notice without PII |
| NV consumer reporting agencies | > 1,000 people notified at one time | Equifax, Experian, TransUnion | Timing and content of the notice |
| NY Attorney General, Department of State, Division of State Police | **Any** NY resident to be notified | The AG's portal, https://formsnym.ag.ny.gov/OAGOnlineSubmissionForm/faces/OAGSBHome. The Department of State says the portal reaches all three required recipients (https://dos.ny.gov/data-breach-reporting-form-and-compliance-guidance-businesses). House rule: also email the form and notice template to the Department of State, security_breach_notification@dos.ny.gov, and save the portal confirmation. The portal's prompt about the Office of Information Technology Services applies to state entities (State Technology Law 208); we are not one, but sending ciso@its.ny.gov a copy costs nothing | NY regulator template; copy of the notice template |
| VT Attorney General | Any VT resident: preliminary notice by day 10; consumer-notice copy and count with individuals | Preliminary form, https://ago.vermont.gov/form/vermont-state-security-breach-preliminary-reporting-form; consumer-notice form, https://ago.vermont.gov/form/vermont-state-security-breach-reporting-form; questions to ago.securitybreach@vermont.gov | VT AG templates (preliminary is confidential by statute, 2435(b)(3)(B)(iv)) |
| TX Attorney General | ≥ 250 TX residents | Electronic Data Breach Report linked from https://www.texasattorneygeneral.gov/consumer-protection/data-breach-reporting (submission errors: databreachnotice@oag.texas.gov). Reports are public | TX AG template (the six fields in 521.053(i)) |
| FL Department of Legal Affairs | ≥ 500 FL residents | Written notice to the Office of the Attorney General, PL-01 The Capitol, Tallahassee, FL 32399-1050; **confirm the current electronic route at incident time** (not found on 2026-10-01) | FL template (the five items in 501.171(3)(b)) |
| CO Attorney General | ≥ 500 CO residents | Online form, https://coag.gov/data-breach-notification-report-form | CO AG template |
| VT, FL, CO, NY, TX consumer reporting agencies | VT, FL, CO > 1,000; NY > 5,000; TX > 10,000 | Equifax, Experian, TransUnion | Timing, distribution and content of the notices |
| Prominent media | HBNR: ≥ 500 residents of one state, in that state. State substitute notice: major statewide media | Press release to outlets serving that state | Media statement template |
| Processors and controllers | See [Processor-originated breaches](#processor-originated-breaches) | | |
| App stores, payment processors | Only if their terms require it; check at incident time | | |

CT identity-theft services (24 months free) apply only if SSN or TIN was exposed
(36a-701b(b)(2)(B)); CA identity-theft services (12 months) apply only if we were the source and SSN
or a government ID number was exposed (1798.82(d)(2)(G)). We do not collect either today. If that
changes, add those services to the notice.

## Notice content checklists

Every individual notice must pass **all** of these lists at once; the template in
`breach-notice-templates.md` is built to.

**HBNR (16 CFR 318.6, https://www.ecfr.gov/current/title-16/section-318.6), plain language,
"clear and conspicuous" (§ 318.2):**

- [ ] What happened, with the date of the breach and the date of discovery, if known
- [ ] The full name or identity of any third party that acquired the information, if known (a
      description only if naming them poses a risk)
- [ ] The types of unsecured PHR identifiable health information involved, including "the
      individual's use of a health-related mobile application" where that is what leaked
- [ ] Steps individuals should take to protect themselves
- [ ] What we are doing to investigate, mitigate harm and prevent recurrence
- [ ] **Two or more** contact methods from: toll-free number, email address, website,
      within-application, postal address
- [ ] Clear and conspicuous: plain heading, short sentences, everyday words, no jargon, key words
      in bold, nothing on the screen that distracts from the notice

**California (Civ. Code 1798.82(d)):**

- [ ] Titled "Notice of Data Breach"
- [ ] Headings, in order: "What Happened?", "What Information Was Involved?", "What We Are
      Doing", "What You Can Do", "For More Information"
- [ ] Text no smaller than 10-point; title and headings clear and conspicuous
- [ ] Our name and contact information
- [ ] List of the types of personal information
- [ ] Date of breach, estimated date or date range, if determinable; **and the date of the notice**
- [ ] Whether notice was delayed for law enforcement
- [ ] A general description of the incident
- [ ] Credit reporting agency numbers and addresses if SSN, licence or CA ID number was exposed
      (the house template includes them always, for WA)

**Washington (RCW 19.255.010(6)):**

- [ ] Our name and contact information
- [ ] List of the types of personal information
- [ ] Time frame of exposure, including breach date and discovery date, if known
- [ ] Toll-free numbers and addresses of the major credit reporting agencies (strictest reading:
      in every WA notice, not only financial breaches)

**New York (GBL 899-aa(7)):**

- [ ] Our contact information
- [ ] **The telephone numbers and websites of the relevant state and federal agencies** that give
      information on breach response and identity theft (template 1 lists the NY Attorney General,
      the NY Department of State Division of Consumer Protection and the FTC)
- [ ] The categories of information accessed or acquired, naming **which elements** of personal
      and private information were involved

**Vermont (9 V.S.A. 2435(b)(5)), clear and conspicuous:**

- [ ] The incident in general terms; the type of information; what we did to protect it from
      further breach
- [ ] A telephone number, toll-free if available
- [ ] Advice to **remain vigilant by reviewing account statements and monitoring free credit
      reports**
- [ ] The approximate date of the breach

**Florida (501.171(4)(e)):** the date, estimated date or date range; a description of the
information accessed; how to contact us about the breach and about the information we hold.

**Colorado (6-1-716(2)(a.2)):** the date or date range; a description of the information; how to
contact us; toll-free numbers, addresses and websites of the credit reporting agencies and the
FTC; and a statement that the person can get information from the FTC and the credit reporting
agencies about **fraud alerts and security freezes**.

**Texas:** no content list was verified on 2026-10-01; the combined template covers the common
elements.

**Connecticut and Nevada:** no statutory content list beyond the above; the combined template
covers them. A credential breach notice in CT and WA must tell people to change the password and
security question on this and every account that reuses them (CGS 36a-701b(f)(1); RCW
19.255.010(4)(d)(i); Civ. Code 1798.82(j)(4)).

**Never** send a credential-breach notice to the mailbox whose credentials were breached when we
furnish that mailbox (CA (j)(5), CT (f)(2), WA (4)(d)(ii)). We do not furnish mailboxes today.

## Notice channels by user type

Contact channels in prod on 2026-10-01 (aggregate counts, GoodParts only): anonymous 60 (no email or
phone; 27 have an Expo push token), Google 9 (email), Apple 3 (email, 2 are Apple private relay),
email 1. Phone sign-in is not live.

| User type | Channels to use | HBNR sufficiency | State-law sufficiency |
|---|---|---|---|
| Chose an email for legal notices (GoodParts, GOO-914) | Email to that address **plus** in-app notice **plus** the website banner | The person specified email as the method for these notices (§ 318.5(a)(1)), so for them email with the in-app notice is a sufficient channel. No confirmation email was sent at sign-up (Nick accepted the risk); a bounce means this person falls back to the rows below | E-SIGN consumer consent is on file: the 2026-10-30 disclosure (15 U.S.C. 7001(c)(1)) and a `legal_notices` row in `public.consents`. This is also NY's express consent (899-aa(5)(b)); keep the per-notice log |
| Signed in with email (Google, email, Apple with a real address) | Email **plus** in-app notice **plus** the website banner | Strictest reading: **not sufficient on its own.** "Electronic mail" means email plus text, in-app message or banner (§ 318.2), and may be used only where the person "specified electronic mail as the primary method of communication" (§ 318.5(a)(1)). We do not collect that preference today, so treat these people as having insufficient contact information and include them in the substitute-notice count as well | Electronic notice must be "consistent with" E-SIGN, 15 U.S.C. 7001. Strictest reading: E-SIGN consumer consent must be on file. We do not record it today, so also rely on substitute notice (insufficient contact information). Credential-only breaches may go by email without that question (CA (j)(4), CT (f)(1), WA (4)(d)(i)) |
| Apple private relay | As above. Mail delivers only if our sending domain is registered with Apple's private email relay service | As above | As above |
| Anonymous, no contact details | In-app notice **plus** push (where a token exists) **plus** website posting **plus** toll-free number **plus** media where required | Insufficient contact information. At 10 or more people: substitute notice by a 90-day conspicuous homepage posting or major print or broadcast media, each with a toll-free number active 90 days (§ 318.5(a)(2)) | Substitute notice: email where held, conspicuous website posting (CA: at least 30 days via a home-page link in larger or contrasting type), and major statewide media (NRS 603A.220(4)(c); CGS 36a-701b(e); RCW 19.255.010(4)(c); Civ. Code 1798.82(j)(3)). In CT the AG notice must state the grounds |
| Deceased person | Next of kin only if the person gave their details and authorized contact (§ 318.5(a)(1)) | | |
| Simple Rituals, BecomingOne, Shanks | Same pattern; these apps have the same anonymous-user gap | | |

State rules that tighten this table:

- **NY:** electronic notice counts only if the person "expressly consented to receiving said
  notice in electronic form" and we keep a log of each notice (899-aa(5)(b)). We hold no such
  consent, so NY residents fall to substitute notice, which requires showing the AG that we lack
  sufficient contact information (899-aa(5)(d)): email where held, conspicuous website posting and
  major statewide media.
- **FL:** direct notice is written notice to a mailing address or email to an email address only
  (501.171(4)(d)). Substitute notice for people with neither: a conspicuous website notice **and**
  print and broadcast media, including major media in urban and rural areas where the people live
  (501.171(4)(f)).
- **VT:** email notice needs our primary communication to be electronic, no link asking for
  personal information and a warning not to reply with personal information, or E-SIGN
  compliance (2435(b)(6)(A)(ii)). Substitute: website posting and major statewide **and regional**
  media (2435(b)(6)(B)).

Urgent cases with possible imminent misuse may add a phone call or other channel, **in addition
to** the notice above, never instead of it (§ 318.5(a)(3)).

Practical consequence today: **every GoodParts breach of any size will need substitute notice**
(website posting for 90 days plus a toll-free number for 90 days) for everyone who has not chosen
a legal-notice email, because no other channel is sufficient under the strictest reading. Send the
direct notices as well; they are the notices people will actually read.

The addresses people chose, read-only, as `postgres` in the SQL editor:

```sql
select n.user_id, n.email, n.set_at, c.version
  from private.notice_contacts n
  join public.consents c on c.id = n.consent_id
 where n.app = 'goodparts' and c.revoked_at is null;
```

An address goes when the person turns it off, deletes their GoodParts data or deletes the account;
the consent row stays, revoked, without the address or its hash.

## In-app security notice

The in-app channel (GOO-913) is a banner at the top of every GoodParts screen, shown at launch and
on every return to the app until the person taps "I’ve read this". It reaches every user type,
including anonymous users with no other channel. Each acknowledgement is recorded per account in
`public.security_notice_acks` as delivery evidence. Text is in `breach-notice-templates.md`,
section 2.

The notice is global: one live notice per app, shown to **every** user of that app, including
anonymous users who never synced the affected data. There is no per-user targeting. Use the
template's "affected your account" title only when the affected set is every account; for an
incident that touched some accounts, publish the neutral variant in template 2, or use the
direct channels for the known set. Notices are kept on the device, so a launch with no network
still shows one, and an acknowledgement tapped offline is sent once the device reconnects.

1. **Publish.** Run as `postgres` in the Supabase SQL editor, or from a service-role session.
   Never test on prod: every user sees a published notice. Rehearse on a local stack first.
   The block below is deliberately not indented: the `$n$` body is published byte for byte
   (only its ends are trimmed), so copy it from here and keep its lines flush left.

```sql
-- Delete [WHO OBTAINED IT, IF KNOWN] when it isn't known. The body is published byte for byte.
select public.operator_create_security_notice(
  p_title => 'Important: a security problem affected your account',
  p_body => $n$On [DATE OF DISCOVERY] we learned that [ONE-SENTENCE DESCRIPTION]. It may have exposed [DATA TYPES] between [START DATE] and [END DATE]. [WHO OBTAINED IT, IF KNOWN]

What we did: [ONE SENTENCE].

What you can do: [ONE OR TWO SENTENCES].

Questions: call [TOLL-FREE NUMBER] or email privacy@feelingmindful.com.

Help from government agencies: FTC, IdentityTheft.gov, 1-877-438-4338; New York Attorney General, ag.ny.gov, 1-800-771-7755; New York Department of State, dos.ny.gov/consumer-protection, 1-800-697-1220.$n$,
  p_created_by => 'nick',
  p_url => null);  -- the website notice URL once Gap 3's page exists
-- Nick signs off this exact text in the incident record:
select id, title, body, url, starts_at from public.security_notices where id = <id>;
select public.operator_publish_security_notice(<id>, 'nick');
```

   The notice is a draft until it is published, and shows from `starts_at` (default: now). An
   acknowledgement is refused before `starts_at`, so none predates delivery.

   **Publishing also sends the push (GOO-920).** Within a minute of `starts_at`, the worker pushes
   a GoodParts notice once to every device with a push token, with template 3's text and nothing
   else: "An important notice about your GoodParts account" / "Open the app to read it." A tap
   opens the app, which shows the banner. There is no separate push step, so publish only when
   the push should go too. The worker records the send in `public.security_notice_pushes` (step
   2). A batch Expo does not answer is tried again in the same pass, up to three tries, and then
   counts in `failed`; only that batch goes again. A send Expo accepted nothing of (Expo down) is
   left unrecorded and tried again after ten minutes; the third attempt is recorded whatever
   happened. A send the worker never finished (it died mid-send) is retried to everyone after ten
   minutes, at most three attempts. Only
   GoodParts registers push tokens, so a notice for another app sends no push. The link, if any,
   must be https on `goodparts.ai` or `feelingmindful.com`. Only one notice per app can be live;
   publishing a second is refused until the first is retired. A notice whose `ends_at` has
   passed cannot be published.
2. **Read acknowledgement counts.** This is the evidence for Phase 5 step 7. It is read-only, so
   it is safe through the Supabase MCP. The numerator:

   ```sql
   select n.id, n.published_at, count(a.id) acked,
          count(a.id) filter (where a.was_anonymous) acked_anonymous,
          count(a.id) filter (where not a.was_anonymous) acked_signed_in,
          count(a.id) filter (where a.carried_to is not null) carried_by_claim,
          count(a.id) filter (where a.account_deleted_at is not null) account_since_deleted,
          min(a.acked_at) first_ack, max(a.acked_at) last_ack
     from public.security_notices n
     left join public.security_notice_acks a on a.notice_id = n.id
    where n.id = <id> group by n.id;
   ```

   The push's counts sit next to them. `tokens` is how many devices it went to; `accepted` and
   `failed` are Expo's answers; `unregistered` (counted in `failed`) were dead tokens, removed.
   About 15 minutes later the worker reads Expo's receipts: `delivered` and `undelivered` are
   Apple's and Google's answers, and `receipts_unknown` had none. If Expo does not answer, the
   worker keeps the ids and asks again each minute; from 23 hours after the send it records what
   it has and counts the rest unknown, and a send already past a day is recorded as all unknown.
   A high `receipts_unknown` therefore means the receipts could not be read; record the ticket
   counts for those. Record bounced (`failed` plus `undelivered`) as Phase 5 step 8 says.

   ```sql
   select notice_id, claimed_at, attempts, sent_at, tokens, accepted, failed, unregistered,
          receipts_checked_at, delivered, undelivered, receipts_unknown
     from public.security_notice_pushes where notice_id = <id>;
   ```

   No row a few minutes after `starts_at` means the worker is not running the push: check that it
   is deployed with GOO-920 and look in Sentry for `noticePush`.

   The denominator is the accounts that could have seen it: those that existed when it was
   published and have not been deleted since. Report the delivery figure as acked / eligible,
   with both numbers, in the incident record. (`auth.users` holds every app's accounts; until
   accounts carry an app marker, this is the GoodParts figure because only GoodParts shows the
   banner.)

   ```sql
   select count(*) filter (where u.is_anonymous) eligible_anonymous,
          count(*) filter (where not u.is_anonymous) eligible_signed_in,
          count(*) eligible
     from auth.users u, public.security_notices n
    where n.id = <id> and u.created_at <= n.published_at and u.deleted_at is null;
   ```

3. **Retire.** Not before 90 days, matching the substitute-notice window:
   `select public.operator_retire_security_notice(<id>, 'nick');`. Acknowledgements stay.
4. **Correct.** A published notice's text and window cannot be edited, even as `postgres` (a
   trigger refuses it): an acknowledgement is evidence of reading that exact text. Retire it and publish a new one; everyone acknowledges again. Record
   both ids in the incident record.
5. **Old builds.** Installs whose bundle predates GOO-913 show nothing, so the other channels in
   the table above still go out.
6. **Retention.** Acknowledgement rows keep `user_id` and outlive the account, and
   `purge_expired_rights_records` deletes each one 5 years after its account's deletion (GOO-933,
   Nick's decision 2026-10-07; /privacy publishes it). The incident record's period is six years
   (Phase 6), so the rows can go first. Closing the incident record therefore copies the notice's
   acknowledgement evidence into it: the notice id and title, when it was published and retired,
   and the count of acknowledgements with the first and last `acked_at`, never a `user_id`.
   ```sql
   select n.id, n.title, n.published_at, n.retired_at, count(a.id) as acks,
          min(a.acked_at) as first_ack, max(a.acked_at) as last_ack
     from public.security_notices n
     left join public.security_notice_acks a on a.notice_id = n.id
    where n.id = <notice id>
    group by n.id;
   ```

## Processor-originated breaches

Most of our data sits with processors. A breach at a processor is our breach to notify: we own or
license the data, so we notify individuals and regulators; the processor notifies us.

Breach-notice terms were read from each vendor's public terms on **2026-10-06**; re-check them at
incident time. The § 318.3(b) delivery log records the PHR-vendor notices sent under GOO-667.
Signed copies and delivery evidence stay in the restricted record, not here; the GOO-667
acknowledgment log holds the reply evidence. Replies are as of that log's check on **2026-10-08**.

| Processor | Holds | Breach-notice term (public terms) | Notice sent | Method | Acknowledgment | Status |
|---|---|---|---|---|---|---|
| Supabase | Database, auth, storage, edge functions, logs | "without undue delay, and where feasible, within forty-eight (48) hours", in writing to the account's contact details. DPA § 10, https://supabase.com/legal/customer-resources/data-processing-addendum | 2026-10-01 | Email to legal@supabase.io | Automated reply 2026-10-01 only; support ticket SU-492139. No substantive acknowledgment | Auto-incorporated |
| Google Cloud (`goodparts-prod`) | Secret Manager, Cloud Logging (old worker and relay request logs, request path with `entry_id` and status, until they expire), Firebase (Simple Rituals). The worker moved to AWS on 2026-10-07 (GOO-945); its Cloud Run service is deleted (GOO-947) | "promptly and without undue delay", to the Notification Email Address set in the Admin Console. CDPA § 7.2.1 and § 13, https://cloud.google.com/terms/data-processing-addendum | 2026-10-01 | Email to legal-notices@google.com | Automated reply 2026-10-01: inbox read only for formal contract notices. Delivery evidenced, no substantive acknowledgment | |
| Amazon Web Services | Account 063331380238: the EC2 worker host, its Docker logs and encrypted EBS volume, SSM parameters under `/goodparts-worker/`, ECR images, Bedrock us-east-1 (recall, part names, embeddings, worker LLM), CloudTrail | "without undue delay", to account administrators by any means, including email; we keep console contacts current. DPA § 9.1 and § 9.4, https://d1.awsstatic.com/legal/aws-dpa/aws-dpa.pdf | 2026-10-02 | Certified mail with electronic return receipt (the Customer Agreement takes notice only by fax, courier or certified mail) | **Pending.** No reply; return receipt pending. The mail service's confirmation lists a different ZIP from the letter, so confirm delivery | BAA acceptance not recorded |
| AssemblyAI | Audio and transcripts in processing | DPA: "without undue delay"; channel not found in public terms. DPA § 8.1, https://www.assemblyai.com/legal/data-processing-addendum. BAA (signed 2026-09-17; public template clause 2(d)): no more than 30 days after discovery, PHI only, https://www.assemblyai.com/legal/business-associate-agreement | 2026-10-01 | Email to legal@assemblyai.com | **Pending.** No reply | BAA likely does not reach non-PHI |
| Sentry | Errors with user ids and breadcrumbs | "promptly and without undue delay", to the account's Notification Email Address. DPA v5.1.0 § 4.2, https://sentry.io/legal/dpa/ | 2026-10-01; paper copy 2026-10-02 | Email to legal@sentry.io; certified mail with electronic return receipt | Replied 2026-10-05: Sentry contacts organization **owners** about incidents. Action: keep Nick's account an owner of every Sentry organization | DPA v5.1.0 needs owner acceptance; until then ToS § 4.4 bars personal data. **Unknown whether in force** |
| Vercel | Web app, connector, OAuth runtime logs | "without undue delay", only for confirmed incidents and only "to the extent required by" law; channel not found in public terms. DPA § 8.c (Pro and Enterprise plans only), https://vercel.com/legal/dpa | 2026-10-07 | Email to legalnotices@vercel.com, cc privacy@vercel.com (the DPA key contact) | **Pending.** No reply. Vercel's terms make email notice effective when receipt is electronically confirmed, so a receipt is still wanted | Missed the 2026-10-01 send list; sent 2026-10-07. Check the April 2026 incident notice subset (GOO-666 A11) |
| RevenueCat | Purchase identities | "without undue delay", in writing, after confirmation; may be delayed for law enforcement or investigation. DPA Annex 2 item 5, https://www.revenuecat.com/dpa | 2026-10-01 | Email to legal@revenuecat.com | **Pending.** No reply. Email notice counts only once receipt is confirmed | |
| Expo | Push tokens and push delivery | No US term. Where GDPR applies, Terms §3.2 makes Expo a processor under SCC Module Two, whose Clause 8.6(c) requires notice "without undue delay"; no channel stated (https://expo.dev/terms §3.2) | 2026-10-01 | Email to legal@expo.dev | **Pending.** No reply | **No US processor terms.** Ask for a DPA (GOO-666 A9) |
| Twilio | None. SMS sign-in was dropped on 2026-10-08 (GOO-822), so the account holds no user data. The row is kept for the notice history | "without undue delay" for data it processes as processor, by email to the addresses designated in the account; as controller, only as the law requires. DPA § 10.3, https://www.twilio.com/en-us/legal/data-protection-addendum | 2026-10-07 | Email to legalnotices@twilio.com, the only notice channel under its ToS § 9.5 | Automated receipt 2026-10-07, then a reply from Legal Ops the same day: incident notices follow the account's notification preferences | Independent controller for numbers. The account email stays as is (routing decision, 2026-10-08) |
| PostHog | Not live | "without undue delay"; no channel in § 7, general notices by post or email to the address in the agreement. DPA § 7.1 and § 11.2, https://posthog.com/dpa | 2026-10-01 | Email to privacy@posthog.com | Acknowledged 2026-10-02. They notify the account owner; another address must be named in the DPA | DPA executed 2026-10-01 |

No public term meets the 72-hour target in clause 1 below. Only Supabase names a figure (48 hours,
where feasible); every other vendor says "without undue delay" or nothing. Most send the notice to
an account contact address. **Routing decision (Nick, 2026-10-08):** each vendor keeps its existing
account email, because every one of them reaches Nick; nothing is rerouted to privacy@. The
§ 318.3(b) notices themselves named privacy@ as the designated contact, and Hermes monitors
privacy@ (see [Roles](#roles)). What keeps a vendor's notice reaching Nick is the account
contact, so keep it current (Gap 6).

Clauses every processor contract or written instruction should carry (strictest reading):

1. Notice to our designated official, privacy@feelingmindful.com, **without undue delay and
   within 72 hours** of the processor discovering a breach affecting our data. Statutes require
   "immediately" (NRS 603A.220(2), RCW 19.255.010(2), Civ. Code 1798.82(b), 9 V.S.A.
   2435(b)(2), GBL 899-aa(3)) or within 10 days (Fla. Stat. 501.171(6)(a)).
2. The notice identifies each affected customer (§ 318.3(b)) and the data categories, time window
   and containment steps.
3. The processor obtains our acknowledgment of receipt (§ 318.3(b)).
4. Preserve logs and cooperate with scoping; no notices to our users or regulators without our
   agreement, unless the law requires the processor to notify.
5. Our written notice that we are a vendor of personal health records subject to 16 CFR Part 318
   (§ 318.3(b)): this is our duty and must go out **before** any breach. Draft in
   `GOO-654-LAUNCH.md`; delivery tracked in GOO-667.

Intake procedure when a processor notice arrives:

1. The day it arrives is day 0 (CA runs from "notification"). Do not wait for the processor's final
   report.
2. Acknowledge receipt in writing the same day; save both messages to the restricted record.
3. Ask for: affected customer ids or the query to find them, data categories, window, attacker
   access path, containment, and whether law enforcement asked for a delay.
4. Run Phases 2 to 7 as for our own breach.

**When we are the processor.** We do not process data for another company today. If that changes
(for example an enterprise or clinic customer), we must notify that customer immediately under
the same statutes and the customer notifies its users. Add that contract's clause to this
section.

**Cross-app.** All four apps share Feeling Mindful's account system. A breach in one app that
reaches shared identity or GoodParts data is a breach for each app whose data is reachable; notify
under each app's name as the person knows it.

## Evidence and scoping sources

Export before retention runs out. Store exports in the restricted incident store, scoped to the
affected ids and window; strip journal content. The copy-paste export recipe and every project id,
region and account are in `breach-containment-recipes.md` § 1.

| Source | What it shows | Retention | Action on day 0 |
|---|---|---|---|
| Supabase `edge_logs` (API gateway) | **Who read what, from where, with which key**: request path and query, method, status, client IP (`cf_connecting_ip`), country, user agent, API-key prefix and hash, JWT role, subject and session id | **7 days** in Supabase, each query at most 24 hours; **90 days** in `s3://goodparts-audit-logs-063331380238/supabase/edge_logs/` (one gzip JSON object per UTC day, GOO-916) | Recipe § 1 for the last 7 days; copy the S3 objects for anything older |
| Supabase `auth_logs`, `auth_audit_logs` | Sign-ins, token refreshes, user and admin auth events | 7 days in Supabase; 90 days in S3 `supabase/<source>/` (GOO-916) | Recipe § 1, or the S3 objects |
| Supabase `postgres_logs` | Statements, roles and errors at the database | 7 days in Supabase; 90 days in S3 `supabase/postgres_logs/` (GOO-916) | Recipe § 1, or the S3 objects |
| Supabase `function_edge_logs` | Requests to Edge Functions, with IP, key and JWT fields | 7 days in Supabase; 90 days in S3 `supabase/function_edge_logs/` (GOO-916) | Recipe § 1, or the S3 objects |
| Supabase `postgrest_logs`, `function_logs`, `storage_logs`, `realtime_logs`, `pgbouncer_logs`, `supavisor_logs`, `workflow_run_logs` | Server process output, not per-request access records (`storage_logs` does record object access) | 7 days in Supabase; 90 days in S3 `supabase/<source>/` (GOO-916) | Export `storage_logs` with the recipe if storage objects (audio) may be involved; the rest only if a lead points there |
| Supabase tables | `llm_calls`, `pipeline_jobs`, `rc_webhook_events`, `deletion_register`, `vendor_erasure_inbox`, `rights_requests`, `mcp_entry_reads`, `auth.sessions`, `auth.refresh_tokens` | Live data | Snapshot affected rows (ids and timestamps only) |
| Supabase backups | Point-in-time state | 7 daily, no PITR | Note which backups exist; do not restore over prod |
| GCP Cloud Logging `_Required` | Admin activity audit logs (Secret Manager, IAM, Cloud Run relay config) | 400 days, cannot be shortened | Query for the window |
| GCP Cloud Logging `_Default` | Cloud Run relay request logs: request path with `entry_id`, status. Before 2026-10-07 (GOO-945), the old Cloud Run worker's logs | 30 days (adjustable) | Export the window; extend retention if the incident is live |
| AWS worker host Docker logs | Worker output on the EC2 host | Bounded by size (3 files of 10 MB), not by days | Copy through SSM Session Manager at once, before any release or `--image` rollback (a release removes the container and its logs); treat as sensitive |
| Firebase Auth (`goodparts-prod`) | Sign-in IPs for Simple Rituals | A few weeks | Export early |
| Sentry | uid-scoped errors, traces, breadcrumbs with entryId and userId | Errors 90 days, spans 30 days | Pull the uid timeline |
| AWS CloudTrail | Management events, read and write, every region, KMS included (IAM, key creation, SSM sessions and commands, `sts:AssumeRole`) | 90-day event history, and **400 days** in `s3://goodparts-audit-logs-063331380238/cloudtrail/` from trail `goodparts-management` (2026-10-30, GOO-916; Glacier Instant Retrieval after 90 days) | Query the event history for the last 90 days; copy the S3 objects for the window. Still no Bedrock data events (decision 015) |
| Amazon Bedrock | **No content evidence.** Model-invocation logging stays off (backend decision 015) | None | Use `llm_calls` in Supabase for who-called-what |
| Vercel runtime logs | Web, connector, OAuth | Short, plan-dependent | Export immediately |
| AssemblyAI dashboard | Transcript job metadata | Vendor-set | |
| RevenueCat | Customer events, audit log | Vendor-set | |
| Expo | Push receipts | About a day | The worker copies a security notice push's receipt counts into `security_notice_pushes` (GOO-920) |
| EAS | Build and update logs | 90 days | |
| GitHub | Secret-scanning alerts, audit log, commit history | | Record the commit and exposure window |

## Phase 5: Notify

1. Fill the templates from `breach-notice-templates.md`; run every checklist above.
2. Nick reviews and signs off each notice in the incident record (who, when, version).
3. **By day 10, before anything else goes out:** the VT AG preliminary notice (any VT resident,
   including unknown-state people) and the catch-all preliminary notice to each non-pre-loaded
   state's regulator. These do not wait for the individual notice.
4. **One business day before individuals:** the catch-all copy of the notice to each
   non-pre-loaded state's regulator.
5. Then, in this order on the same day, unless a law-enforcement delay applies:
   1. CT Attorney General (must not be later than the residents' notice).
   2. NY Attorney General, Department of State and Division of State Police, with a copy of the
      notice template (any count; must not delay the residents' notice).
   3. Individuals, all channels at once.
   4. Website posting and the toll-free number go live.
   5. VT AG: count and copy of the consumer notice.
   6. FTC form.
   7. Where thresholds are met: TX AG (250), FL Department of Legal Affairs (500), CO AG (500),
      WA AG, CA AG sample, consumer reporting agencies (NV, VT, FL, CO over 1,000; NY over 5,000;
      TX over 10,000), media.
6. If the individual notice slips past day 30 for any reason, the TX AG, FL Department and CO AG
   notices still go out by day 30 on their own, with what is known; supplement later (Fla. Stat.
   501.171(3)(d) allows supplemental information at any time).
7. Record each send with UTC time, channel, count delivered, count bounced and the evidence
   (message ids, push receipts, in-app acknowledgments from the count query in
   [In-app security notice](#in-app-security-notice), form confirmation numbers).
8. Bounced or undeliverable people move to the substitute-notice count.

## Phase 6: Record

Close the incident record:

- Every clock, with the date met and the evidence.
- Every reason for delay, day by day (16 CFR 318.4(c)).
- For an HBNR breach under 500 that was not filed with the FTC at notice time: add it to the annual
  log and file by the first day of March (60 days after year end; February 29 in a leap year).
  House rule is to file at notice time, so this should be empty.
- Non-reportable determinations, with the evidence for each "no" in the decision tree.
- For an in-app security notice: its acknowledgement evidence, per
  [In-app security notice](#in-app-security-notice) step 6 (counts and dates, no account ids). The
  acknowledgement rows themselves are purged 5 years after each account's deletion.
- Keep the record for at least six years (strictest common record period; no regime here sets a
  shorter one).

## Phase 7: Review

Within 14 days of the last notice:

1. Root cause and the fix, filed as Linear tickets that contain no personal data.
2. Which step of this runbook was slow or wrong; change the runbook in the same week.
3. Re-check processor terms if a processor was involved.
4. Whether the FTC or a state AG has asked follow-up questions, and the answers.

## Tabletop rehearsal

Run once before launch and once a year after: `context/compliance/breach-tabletop.md` holds the
scenarios, the expected answers and the rehearsal record.

## Gaps

Each gap names the ticket to file or the existing ticket that covers it. None of these were filed
by this change.

1. **In-app notice: done by GOO-913, push by GOO-920.** `public.security_notices` holds one live
   notice per app, written by service-role operator functions; `public.security_notice_acks`
   records each account's acknowledgement through `ack_security_notice` as delivery evidence,
   linked to the claiming account on an anonymous-to-signed-in claim and kept after deletion. The
   GoodParts app shows it as a banner until acknowledged (pure JS, OTA-safe). See
   [In-app security notice](#in-app-security-notice). Publishing a GoodParts notice also pushes
   template 3's text to every push token, recorded with Expo's tickets and receipts in
   `public.security_notice_pushes` (GOO-920). **Still open:** a link back to the notice from
   Settings for 90 days; and the
   same banner in Simple Rituals, BecomingOne and Shanks (decision 021 Q4; the table's `app`
   column is ready for them); and per-user targeting, if an incident ever touches only a known
   set of accounts.
2. **Primary-contact preference and E-SIGN consent: GoodParts email done by GOO-914.** Settings,
   then Privacy & data, then Legal notices records the address with a `legal_notices` consent to
   the 2026-10-30 disclosure; see [Notice channels](#notice-channels-by-user-type). It reaches only
   people on a build with the screen who chose to set it. **Still open** (follow-up beads): a
   confirmation email to the address, a phone channel, and the same choice in Simple Rituals.
3. **No toll-free number** for substitute notice (§ 318.5(a)(2), 90 days). Covered by GOO-915,
   including a pre-built, unpublished notice page on the marketing site.
4. **Backup owner: closed, replaced by continuity controls (Nick, 2026-10-08).** Nick is the sole
   designated incident official; see [Roles](#roles). privacy@ delivery to two destinations and
   the Hermes watch were verified 2026-10-08. Revisit when a second person joins.
5. **§ 318.3(b) provider notices sent to every processor; some replies outstanding.** Email went
   to Supabase, Google Cloud, Sentry, AssemblyAI, PostHog, RevenueCat and Expo on 2026-10-01,
   certified mail to AWS and Sentry on 2026-10-02, and email to Vercel and Twilio on 2026-10-07
   (see the [processor table](#processor-originated-breaches)). As of 2026-10-08: PostHog
   acknowledged; Sentry and Twilio replied; Supabase and Google sent automated replies only.
   **Pending:** Vercel (a receipt is still wanted, since its terms make email notice effective
   on electronic confirmation), AssemblyAI, RevenueCat, Expo and AWS (paper; return receipt
   pending). Covered by GOO-667.
6. **Processor breach-clause table filled (2026-10-06), but no term meets the 72-hour target.**
   Rerouting each account's breach-notification address to privacy@ is closed by decision
   (Nick, 2026-10-08): each vendor keeps its existing account email, which reaches Nick. Keep
   those account contacts current, and keep Nick's account an owner of every Sentry organization
   (Sentry contacts owners). Still open: confirm the Vercel plan is Pro or Enterprise, since its
   DPA covers only those; Expo has no US processor terms, only SCC Module Two where GDPR applies
   (Gap 7). Covered by GOO-667.
7. **Sentry DPA acceptance and AWS BAA acceptance unrecorded; no Expo DPA.** Covered by GOO-666.
8. **Log retention shorter than a 30-day scoping window: closed (GOO-916, 2026-10-30).** Every
   Supabase log source is copied daily to `s3://goodparts-audit-logs-063331380238/supabase/` and kept
   90 days; the CloudTrail trail `goodparts-management` keeps management events 400 days under
   `cloudtrail/`. `backend/docs/supabase-log-archive.md` owns both. Bedrock data events stay off
   (decision 015).
9. **Apple private relay sender registration unverified.** Check before relying on email to
   Apple users (part of ticket 2).
10. **Restricted incident store: closed (Nick, 2026-10-08).** Incident records live in a Google
    Drive folder owned by nick@feelingmindful.com and shared with no one. Nothing goes in Linear.
11. **Unverified citations:** NRS 603A.040(2) exclusions; the CT text was checked against the
    Justia 2025 mirror plus official excerpts; the WA AG submission form URL; the CO subsection
    letters ((1)(e), (1)(g), (1)(h), (2)(c), (2)(d), (2)(f)) were read from the colorado.public.law
    mirror and the AG's pages, not the official CRS text; TX 521.002 and 521.053(a), (b), (d), (h)
    from the texas.public.law mirror (521.053(i) from SB 768's enrolled text and the AG's page);
    the FL Department of Legal Affairs' electronic submission route. NY, VT and FL text was read on
    the official sites on 2026-10-01. Re-check before relying on them.
12. **Remaining jurisdictions not researched.** Only nine states are pre-loaded; every other state,
    DC and the territories run on the catch-all rule. **Ticket to file:** "Breach runbook: research
    the remaining jurisdictions for content conflicts and clocks shorter than day 10", and get the
    owner decision under [Scope](#which-states-are-pre-loaded-and-the-catch-all-for-the-rest) signed
    before launch.
13. **Legacy Supabase keys still live.** Partly closed by GOO-1022 (2026-10-09): the worker and
    web moved to the secret key, local tooling to the new keys, and all six Edge Functions
    (`apple-revoke`, `bind-session`, `embed-query`, `recall-answer`, `suggest-part-names`,
    `transcribe`) already use the new keys, because the platform fills `SUPABASE_SERVICE_ROLE_KEY`
    and `SUPABASE_ANON_KEY` with them (verified in `edge_logs`). Every current app build sends the
    publishable key. Still open: an older installed build could send the legacy `anon` key, so
    the legacy keys stay enabled until a 72-hour `edge_logs` sweep shows no legacy traffic (S6) and
    the owner approves disabling them (S7), then revoking the legacy HS256 secret (S8). Until then a
    leaked legacy `service_role` key is revoked as in `breach-containment-recipes.md` § 2(b), at the
    cost of any such old build. Supabase says the legacy keys keep working only until the end of
    2026. Tracked in GOO-1022.
14. **Vermont pre-breach affirmation (optional owner decision).** A data collector that swears in
    advance, on the AG's form, that it has written breach policies is excused from the 14-business-
    day preliminary notice but must still notify the AG before consumers
    (2435(b)(3)(B)(ii); form at
    https://ago.vermont.gov/sites/ago/files/2026-07/AGO%20Data%20Security%2014%20day%20Affirmation.pdf).
    The house day-10 rule makes it unnecessary; it is listed so the choice is a decision, not an
    omission.
