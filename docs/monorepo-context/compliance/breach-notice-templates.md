# Breach notice templates (GOO-903)

> **Not legal advice.** Compliance-reviewer work product; see `breach-runbook.md`. Every template
> must pass the runbook's notice-content checklists before it is sent. Placeholders are in
> `[SQUARE BRACKETS]`. Delete any sentence that is not true for this incident; never send a
> placeholder.

Built from 16 CFR 318.6, the FTC's sample notices (Appendix A to 89 FR 47054,
https://www.govinfo.gov/content/pkg/FR-2024-05-30/pdf/2024-10855.pdf), Cal. Civ. Code
1798.82(d), RCW 19.255.010(6)-(7), CGS 36a-701b, GBL 899-aa(7)-(8), 9 V.S.A. 2435(b)(3)-(5), Tex.
Bus. & Com. Code 521.053(i), Fla. Stat. 501.171(3)-(4) and C.R.S. 6-1-716(2). Write at a plain reading level: short
sentences, everyday words, no legal or technical jargon (HBNR "clear and conspicuous", § 318.2).

Contents:

1. Individual notice (email and letter)
2. In-app notice
3. Push text
4. Website posting (substitute notice)
5. FTC form preparation
6. Connecticut Attorney General
7. Washington Attorney General
8. California Attorney General sample
9. Consumer reporting agencies (NV, VT, FL, CO, NY, TX)
10. Media statement
11. New York: Attorney General, Department of State, Division of State Police
12. Vermont Attorney General: preliminary notice, then consumer-notice copy
13. Texas Attorney General
14. Florida Department of Legal Affairs
15. Colorado Attorney General
16. Catch-all regulator notices (every non-pre-loaded state)

---

## 1. Individual notice (email and letter)

Send in at least 10-point type (CA). Subject line for email: **Notice of Data Breach: your
[APP NAME] account**. Do not use a "no-reply" sender; replies must reach privacy@.

> # Notice of Data Breach
>
> **Date of this notice:** [DATE]
>
> We are writing to tell you about a security problem that affected your [APP NAME] account. We
> are sorry. This notice explains what happened, what information was involved, what we are
> doing and what you can do.
>
> ## What Happened?
>
> On [DATE OF DISCOVERY], we learned that [PLAIN DESCRIPTION, e.g. "a key that gives full access
> to our database was published by mistake"]. [THIRD PARTY NAME, or "an unknown person"] used it
> to [view / copy] information from our systems between [START DATE] and [END DATE]. [If the date
> is uncertain: "We believe this happened on or about [DATE]."]
>
> [If delayed for law enforcement: "A law-enforcement agency asked us to delay this notice so it
> would not interfere with its investigation. This notice was delayed for that reason."]
> [Otherwise: "This notice was not delayed for law enforcement."]
>
> ## What Information Was Involved?
>
> The information involved was:
>
> - [Your name / your email address / your phone number]
> - **The fact that you use [APP NAME], an app for [journaling about your feelings / meditation /
>   daily rituals]**
> - [Your journal entries, including what you wrote or recorded and the summaries the app made]
> - [Your audio recordings and their transcripts]
> - [Your account sign-in information]
>
> [We do not collect Social Security numbers, driver's licence numbers or payment card numbers,
> so none were involved.]
>
> ## What We Are Doing
>
> - We [closed the access / replaced the exposed key / turned off the feature] on [DATE].
> - We [signed out every session / reset sign-in tokens] so old sign-ins no longer work.
> - We are investigating [with the help of NAME] and have told [the Federal Trade Commission /
>   state Attorneys General / law enforcement].
> - To stop this happening again, we are [SPECIFIC FIX].
>
> ## What You Can Do
>
> - **Sign in again** to [APP NAME] and check that your entries look right.
> - [Credential breach: **Change your password and security question** for [APP NAME] and for any
>   other account where you used the same password or question.]
> - Be careful with messages that mention your use of [APP NAME] or details from your journal.
>   We will never ask you for your password or a sign-in code, and we will never ask you to reply
>   to this notice with personal information.
> - Stay alert: review your account statements and check your free credit reports.
> - You can export or delete your data at any time in **Settings, Privacy & data**.
> - You can ask the major credit reporting agencies for a free credit report or a security freeze:
>   - Equifax: 1-800-685-1111, P.O. Box 740241, Atlanta, GA 30374, equifax.com
>   - Experian: 1-888-397-3742, P.O. Box 9554, Allen, TX 75013, experian.com
>   - TransUnion: 1-888-909-8872, P.O. Box 2000, Chester, PA 19016, transunion.com
>
>   [Confirm these numbers and addresses on each agency's website before sending.]
> - You can get information about **fraud alerts and security freezes** from the Federal Trade
>   Commission and from the credit reporting agencies above. Free credit reports:
>   annualcreditreport.com, 1-877-322-8228.
> - Government agencies that help with data breaches and identity theft:
>   - Federal Trade Commission: IdentityTheft.gov, 1-877-438-4338
>   - New York Attorney General: ag.ny.gov, 1-800-771-7755
>   - New York Department of State, Division of Consumer Protection:
>     dos.ny.gov/consumer-protection, 1-800-697-1220
>   - [Your state Attorney General: add each pre-loaded state's consumer line when its residents
>     are notified; confirm every number on the agency's site before sending.]
>
> ## For More Information
>
> Feeling Mindful Labs LLC, [POSTAL ADDRESS].
>
> - Call us free at **[TOLL-FREE NUMBER]**, [HOURS AND TIME ZONE], until at least [DATE + 90 DAYS].
> - Email **privacy@feelingmindful.com**.
> - Read updates at **[WEBSITE NOTICE URL]**.
> - Open **[APP NAME]** to read this notice in the app.

Checklist reminders: the third party is named if known; both the breach and discovery dates are
present; the notice date is present; at least two contact methods (this template has four); the
credit-agency block stays in for every WA resident; the state and federal agency block stays in
for every NY resident (899-aa(7)); the vigilance line stays in for VT (2435(b)(5)(E)) and the
fraud-alert line for CO (6-1-716(2)(a.2)). For NY, the "What Information Was Involved?" list must
name each element (for example "account identifier" and "information about your mental
condition: journal entries"), not a summary.

## 2. In-app notice

Shown as a banner at the top of every screen, at launch and on every return to the app, until the
person taps "I’ve read this". It cannot be dismissed any other way, and it covers no control: the
screens move down below it. A fixed "Security notice" label and an error-toned leading edge mark
it as an alert. Accessibility focus moves to the title (held while a recording is live). Do not
publish it alongside other banners or sheets (clear and conspicuous, § 318.2); the app's own
short toasts may still appear beneath it, never over it. The acknowledgement is recorded per
account as delivery evidence. How to publish, count and retire it: runbook,
[In-app security notice](breach-runbook.md#in-app-security-notice).

It is plain text: no bold, no links in the body. "Read the full notice" appears below the body
only when the notice has a URL set (https on goodparts.ai or feelingmindful.com). A link back to
the notice from Settings for 90 days is a follow-up.

The notice is shown to **every** user of the app: there is no per-user targeting. The title
below says the reader's account was affected, so use it only when every account was. For an
incident that touched some accounts, use the neutral variant.

Title (at most 120 characters):

> Important: a security problem affected your account

Neutral title, when not every account was affected (approved by Nick, 2026-10-31):

> Important: a security problem at GoodParts

and open the body with "It may have affected your account." before the first sentence.

Body (at most 4,000 characters):

> On [DATE OF DISCOVERY] we learned that [ONE-SENTENCE DESCRIPTION]. It may have exposed
> [DATA TYPES] between [START DATE] and [END DATE]. [WHO OBTAINED IT, IF KNOWN, e.g. "[NAME OR
> ORGANIZATION] copied this information." or "[COMPANY NAME] received this information by
> mistake."]
>
> What we did: [ONE SENTENCE].
>
> What you can do: [ONE OR TWO SENTENCES].
>
> Questions: call [TOLL-FREE NUMBER] or email privacy@feelingmindful.com.
>
> Help from government agencies: FTC, IdentityTheft.gov, 1-877-438-4338; New York Attorney
> General, ag.ny.gov, 1-800-771-7755; New York Department of State, dos.ny.gov/consumer-protection,
> 1-800-697-1220.

Actions: [Read the full notice] (only with a URL) [I’ve read this]

Keep the who-obtained-it sentence only when we know who acquired the information (§ 318.6: third
parties that acquired it, where known). If we don't know, delete it; never write "unknown" in the
in-app notice. Use a description such as 'A person outside GoodParts' instead of a name only when
naming them would put someone at risk. Template 1 keeps "an unknown person". Approved by Nick,
2026-10-31 (GOO-921).

The agency line stays in because New York's content rule applies "regardless of the method by
which notice is provided" (GBL 899-aa(7)).

The full notice behind the link is template 1, unchanged.

## 3. Push text

It carries no health information or detail and points to the full notice. It is
`PUSH_COPY.notice` in `backend/worker/src/push.ts` (GOO-920), sent as a title and a body: "An
important notice about your GoodParts account" / "Open the app to read it." Publishing a GoodParts
notice sends it; see the runbook's In-app security notice section.

- **Push:**
  > An important notice about your [APP NAME] account. Open the app to read it.

## 4. Website posting (substitute notice)

Post on the **home page** of feelingmindful.com and the app's marketing page, as a conspicuous
banner or a link in larger, contrasting type, labelled to show its importance. Keep it up for **at
least 90 days** (HBNR § 318.5(a)(2); CA requires 30). The toll-free number must stay active for the
same 90 days.

> **Notice of Data Breach: [APP NAME]**
>
> [Full text of template 1, with "you" meaning anyone who used [APP NAME] between [START DATE] and
> [END DATE].]
>
> **Was my information involved?** Call **[TOLL-FREE NUMBER]**, [HOURS], or email
> privacy@feelingmindful.com from the address on your account. If you used the app without an
> account, open the app to see whether this notice applies to you.

## 5. FTC form preparation

File through the FTC's online Notice of Breach of Health Information,
https://www.ftc.gov/business-guidance/health-breach-form (16 CFR 318.5(c)). House rule: file on the
same day as individual notice, whatever the count. Fields to have ready (confirm against the live
form):

- Entity name, address, type (vendor of personal health records), contact person and details
- Number of people affected, and whether 500 or more
- Date of breach and date of discovery
- Type of breach (unauthorized acquisition, unauthorized disclosure, hacking, other)
- Types of information involved
- Description of the breach, safeguards in place, and actions taken
- Dates and methods of individual notice; whether substitute and media notice were given
- Law-enforcement delay, if any

Save the confirmation page into the incident record.

## 6. Connecticut Attorney General

Due **no later than** notice to CT residents, at any count (CGS 36a-701b(b)(2)(A)). Submit through
the online form linked from https://portal.ct.gov/ag/sections/privacy/reporting-a-data-breach.
Send updates to ag.breach@ct.gov quoting the PR# case number.

> **Re: Notice of data breach under Conn. Gen. Stat. § 36a-701b**
>
> Feeling Mindful Labs LLC, [ADDRESS], operator of [APP NAME], reports a breach of security
> affecting [NUMBER] Connecticut residents [or: "an estimated [NUMBER]; residence is unknown for
> [NUMBER] people, who are included"].
>
> - **Date of breach:** [DATE OR RANGE]. **Date of discovery:** [DATE].
> - **What happened:** [TWO OR THREE SENTENCES].
> - **Information involved:** [CATEGORIES, e.g. name; email address; information about mental
>   condition (journal entries); account credentials].
> - **Containment:** [STEPS AND DATES].
> - **Notice to residents:** sent [DATE] by [METHODS]. A copy is attached.
> - **Substitute notice:** [If used: "We used substitute notice because we lack sufficient contact
>   information for [NUMBER] residents: the app permits use without an account, and [DETAIL].
>   Substitute notice consists of email where held, a conspicuous posting at [URL], and notice to
>   major statewide media ([OUTLETS])."] (Required to justify substitute notice, 36a-701b(e).)
> - **Identity-theft services:** not applicable; no Social Security or taxpayer identification
>   numbers were involved.
> - **Contact:** [NAME], privacy@feelingmindful.com, [PHONE].

## 7. Washington Attorney General

Required if more than 500 WA residents are notified for one breach; due **within 30 days of
discovery** (RCW 19.255.010(7)). Submit via the route on
https://www.atg.wa.gov/washington-s-data-breach-notification-laws (confirm the current form).
Update it when facts unknown at submission become known.

> **Data breach notice under RCW 19.255.010(7)**
>
> Feeling Mindful Labs LLC, [ADDRESS], operator of [APP NAME].
>
> 1. **Number of Washington consumers affected:** [NUMBER, or "an estimated [NUMBER]"].
> 2. **Types of personal information:** [CATEGORIES].
> 3. **Time frame of exposure:** [START] to [END]. **Date of breach:** [DATE]. **Date of
>    discovery:** [DATE].
> 4. **Containment:** [SUMMARY OF STEPS AND DATES].
> 5. **Sample notice:** attached, with no personal information.
>
> Contact: [NAME], privacy@feelingmindful.com, [PHONE].

## 8. California Attorney General sample

Required if more than 500 CA residents are notified for one breach: submit **one sample copy** of
the individual notice, with no personal information, **within 15 days after** notifying consumers
(Civ. Code 1798.82(f)). House rule: submit it the same day. Use the online form,
https://oag.ca.gov/ecrime/databreach/report-a-breach.

The sample is template 1 with every personal field replaced by a generic one: "Dear [APP NAME]
user", no names, addresses, account ids or dates of birth. Keep the "Notice of Data Breach" title,
the five headings and the date of the notice.

## 9. Consumer reporting agencies (NV, VT, FL, CO, NY, TX)

Required when notices at one time exceed: 1,000 (NRS 603A.220(6); 9 V.S.A. 2435(c); Fla. Stat.
501.171(5); C.R.S. 6-1-716(2)(d)), 5,000 NY residents (GBL 899-aa(8)(b)) or 10,000 (Tex. Bus. &
Com. Code 521.053(h)). Send to Equifax, Experian and TransUnion (confirm each agency's current
breach-notification address). Do not send names or other personal information.

> Feeling Mindful Labs LLC notifies you under [STATUTES] that on [DATE] it notified [NUMBER]
> people of a breach of security. Notice was given by [METHODS] (distribution). A copy of the
> notice is attached (content). Contact: privacy@feelingmindful.com, [PHONE].

## 10. Media statement

For HBNR media notice (500 or more residents of one state: prominent outlets serving that state,
16 CFR 318.5(b)) and for state substitute notice (major statewide media). Issue on the same day as
individual notice.

> **FOR IMMEDIATE RELEASE: [DATE]**
>
> **Feeling Mindful Labs notifies [APP NAME] users of a data breach**
>
> Feeling Mindful Labs LLC, maker of the [APP NAME] app, is notifying people about a security
> problem that may have exposed their information.
>
> On [DATE OF DISCOVERY], the company learned that [ONE-SENTENCE DESCRIPTION]. Between [START]
> and [END], [THIRD PARTY or "an unknown person"] may have [viewed / copied] [DATA TYPES],
> including the fact that people used [APP NAME], an app for [PURPOSE].
>
> The company [CONTAINMENT STEPS] and has notified [the Federal Trade Commission and state
> Attorneys General].
>
> People who used [APP NAME] between [START] and [END] should [PROTECTIVE STEPS].
>
> To find out whether your information was involved, call **[TOLL-FREE NUMBER]**, [HOURS], until
> at least [DATE + 90 DAYS], email privacy@feelingmindful.com, or visit [WEBSITE NOTICE URL].
>
> Media contact: [NAME], [EMAIL].

## 11. New York: Attorney General, Department of State, Division of State Police

Required when **any** New York resident is to be notified, whatever the count, and sent so it does
not delay the residents' notice (GBL 899-aa(8)(a)). Unknown-state people count as possible NY
residents, so in practice this goes out for every reportable GoodParts breach. Submit through the
AG's portal, https://formsnym.ag.ny.gov/OAGOnlineSubmissionForm/faces/OAGSBHome, which the
Department of State says reaches all three agencies. House rule: also email the same text and the
notice template to security_breach_notification@dos.ny.gov (Department of State, Division of
Consumer Protection) and save every confirmation.

> **Re: Notice under N.Y. Gen. Bus. Law § 899-aa(8)(a)**
>
> Feeling Mindful Labs LLC, [ADDRESS], operator of [APP NAME], reports a breach of the security
> of the system affecting an estimated [NUMBER] New York residents [or: "[NUMBER] people whose
> state of residence is unknown, all treated as possible New York residents"].
>
> - **Date of breach:** [DATE OR RANGE]. **Date of discovery:** [DATE].
> - **Information accessed or acquired:** [EACH ELEMENT, e.g. account identifier; information
>   about mental condition (journal entries); email address].
> - **Timing of notice to residents:** [DATE].
> - **Content:** a copy of the notice template is attached.
> - **Distribution:** [METHODS: email to [N]; in-app notice; push to [N]; website posting at
>   [URL]; statewide media [OUTLETS]].
> - **Substitute notice:** [If used: "We do not have sufficient contact information for [NUMBER]
>   residents: the app permits use without an account and stores no email, phone or address for
>   them. We therefore use substitute notice under § 899-aa(5)(d): email where held, conspicuous
>   posting at [URL], and notice to major statewide media."]
> - **Consumer reporting agencies:** [notified on [DATE] / not required: fewer than 5,001 NY
>   residents].
> - **Contact:** [NAME], privacy@feelingmindful.com, [PHONE].

## 12. Vermont Attorney General

**Preliminary notice** (any VT resident, including unknown-state people): due within **14 business
days** of discovery or before consumer notice, whichever is sooner; house rule **day 10** (9
V.S.A. 2435(b)(3)(B)(i)). It is confidential by statute ((b)(3)(B)(iv)). Use the AG's preliminary
form, https://ago.vermont.gov/form/vermont-state-security-breach-preliminary-reporting-form. If
the breach date is unknown, send it as soon as it is known ((b)(3)(B)(iii)).

> - **Entity:** Feeling Mindful Labs LLC, [ADDRESS]; type: other commercial.
> - **Submitted by:** [NAME], [TITLE], privacy@feelingmindful.com, [PHONE].
> - **Breach occurred:** [DATE OR "unknown; will follow"]. **Breach discovered:** [DAY 0].
> - **Description:** [TWO OR THREE SENTENCES: what was exposed (categories only), how, and that
>   investigation and containment are under way].

**Consumer-notice copy** (when VT consumers are notified, 2435(b)(3)(C)): the number of Vermont
consumers affected, if known, and a copy of the consumer notice, through
https://ago.vermont.gov/form/vermont-state-security-breach-reporting-form. Optionally add a second
copy with the types of information redacted, which the AG uses for public posting
((b)(3)(C)(ii)).

## 13. Texas Attorney General

Required if **250 or more** Texas residents are involved; due as soon as practicable and **no
later than day 30** (Tex. Bus. & Com. Code 521.053(i), as amended by SB 768 (2023)). Submit only
through the AG's electronic Data Breach Report, linked from
https://www.texasattorneygeneral.gov/consumer-protection/data-breach-reporting. The report is
public. Have these six answers ready:

> 1. **Nature and circumstances of the breach:** [DESCRIPTION, categories only].
> 2. **Texas residents affected at the time of this report:** [NUMBER].
> 3. **Texas residents already sent notice by mail or other direct method:** [NUMBER].
> 4. **Measures taken:** [CONTAINMENT AND DATES].
> 5. **Measures we intend to take:** [PLAN].
> 6. **Law enforcement:** [engaged: AGENCY / not engaged].

## 14. Florida Department of Legal Affairs

Required if **500 or more** Floridians are affected; due **no later than day 30** (Fla. Stat.
501.171(3)(a)). The individual notice may take 15 more days only if good cause is given to the
Department **in writing within those 30 days**. Confirm the current submission route at incident
time (written notice to the Office of the Attorney General, PL-01 The Capitol, Tallahassee, FL
32399-1050, at minimum).

> **Re: Notice of security breach under Fla. Stat. § 501.171(3)**
>
> 1. **Synopsis of events:** [DESCRIPTION AS KNOWN TODAY].
> 2. **Floridians affected or potentially affected:** [NUMBER].
> 3. **Free services offered:** [none / SERVICE AND HOW TO USE IT].
> 4. **Notice to individuals:** a copy is attached [or: "notice will be sent on [DATE] by
>    [METHODS]"].
> 5. **Contact:** [NAME], [ADDRESS], [PHONE], privacy@feelingmindful.com.
>
> [Only if requesting the extension: "We request 15 additional days for notice to individuals
> under § 501.171(3)(a) for this good cause: [REASON]."]

On request, the Department may ask for a police, incident or forensics report, our breach
policies and the steps taken (501.171(3)(c)); keep them ready in the incident record.

## 15. Colorado Attorney General

Required if **500 or more** Coloradans are affected; due **no later than day 30** (C.R.S.
6-1-716(2)(f)). Use https://coag.gov/data-breach-notification-report-form. The form asks for the
breach dates and the date of determination; give day 0 as the date of determination.

> Feeling Mindful Labs LLC, [ADDRESS], operator of [APP NAME]: [NUMBER] Colorado residents;
> breach [DATE OR RANGE]; determined [DAY 0]; information involved [CATEGORIES]; notice to
> residents [DATE, METHODS]; contact [NAME], privacy@feelingmindful.com, [PHONE].

## 16. Catch-all regulator notices (every non-pre-loaded state)

Under the runbook's catch-all rule, every state, territory and DC that is not pre-loaded gets the
template 12 **preliminary** text by **day 10**, addressed to its Attorney General (or the regulator
its statute names), and a copy of template 1 with the number of residents (or "unknown; included
as a possible resident") **one business day before** the individual notice. Use the regulator's
own form where one exists and record where each was sent.
