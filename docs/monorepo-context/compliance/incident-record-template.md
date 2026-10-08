# Incident record template (restricted)

> **Not legal advice.** Compliance-reviewer work product; see `breach-runbook.md`.

**This file is a blank template. Never fill it in inside this repository.** Copy it into the
restricted incident store (see Gaps 10 in `breach-runbook.md`) and fill in the copy there. Linear,
Slack, email threads and this repository may carry only the incident ID.

Rules for every entry:

- **No journal content.** No entry text, audio, transcripts, parts, insights, prompts, mood values
  or screenshots that show them. Describe data by category and count only.
- No passwords, keys, tokens or OTP codes, even revoked ones. Name the key by type and last four
  characters at most.
- User ids may appear only in the affected-person export attached to this record, never in the
  narrative.
- Every timestamp in UTC, ISO 8601.
- Append; do not edit earlier entries. Correct by adding a new dated entry.

---

## 1. Identity

| Field | Entry |
|---|---|
| Incident ID | INC-YYYY-NN |
| Apps involved | GoodParts / BecomingOne / Shanks Awareness Training / Simple Rituals |
| Incident lead | |
| Backup owner | None while a company of one; see the runbook's Roles |
| Record opened (UTC) | |
| Status | open / notifying / closed / not reportable |

## 2. Day 0

| Field | Entry |
|---|---|
| Day 0 (UTC date) | |
| 60-day outer deadline (day 0 + 60) | |
| What fixes day 0 (first knowledge, should-have-known, or third-party notification) | |
| Source (alert, email, processor notice, user report), with message id | |
| Who first knew, and when | |
| Gap between "should have known" and "knew", and why | |

## 3. Clock table

Copy every row from the runbook's deadline table that may apply. Unknown-state people put every
pre-loaded state in scope, and every other jurisdiction gets the two catch-all rows.

| Regime | Recipient | Trigger met? (Y/N/unknown) | Deadline (date) | Sent (UTC) | Evidence |
|---|---|---|---|---|---|
| House rule | VT AG preliminary + catch-all preliminary notices | | Day 10 = | | |
| House rule | Individuals | | Day 30 = | | |
| HBNR | Individuals | | Day 60 = | | |
| HBNR | FTC | | With individuals | | |
| HBNR | Media (state:) | | | | |
| HBNR | Substitute notice (≥ 10 insufficient contact) | | | | |
| NV 603A.220 | Individuals | | Most expedient | | |
| NV 603A.220(6) | Consumer reporting agencies (> 1,000) | | | | |
| CT 36a-701b | Individuals | | Day 60 = | | |
| CT 36a-701b(b)(2)(A) | Attorney General | | No later than individuals | | |
| WA 19.255.010 | Individuals | | Day 30 = | | |
| WA 19.255.010(7) | Attorney General (> 500) | | Day 30 = | | |
| CA 1798.82 | Individuals | | Day 30 = | | |
| CA 1798.82(f) | Attorney General sample (> 500) | | 15 days after individuals | | |
| NY 899-aa(2) | Individuals | | Day 30 = | | |
| NY 899-aa(8)(a) | AG, Department of State, State Police (any count) | | With individuals, sent first | | |
| NY 899-aa(8)(b) | Consumer reporting agencies (> 5,000) | | With individuals | | |
| VT 2435(b)(3)(B) | AG preliminary notice | | 14 business days = ; house day 10 = | | |
| VT 2435(b)(1), (b)(3)(C) | Individuals; AG count and notice copy | | Day 45 = ; house day 30 = | | |
| TX 521.053(b) | Individuals | | Day 60 = ; house day 30 = | | |
| TX 521.053(i) | Attorney General (≥ 250) | | Day 30 = | | |
| FL 501.171(4)(a) | Individuals | | Day 30 = | | |
| FL 501.171(3)(a) | Department of Legal Affairs (≥ 500) | | Day 30 = | | |
| CO 6-1-716(2)(a) | Individuals | | Day 30 = | | |
| CO 6-1-716(2)(f) | Attorney General (≥ 500) | | Day 30 = | | |
| VT, FL, CO, NY, TX | Consumer reporting agencies (thresholds in the runbook) | | With individuals | | |
| Catch-all: [state] | Regulator preliminary notice | | Day 10 = | | |
| Catch-all: [state] | Regulator copy of notice | | One business day before individuals | | |
| Other state (researched): | | | | | |

## 4. Timeline

| UTC time | Who | Action or finding | Evidence reference |
|---|---|---|---|
| | | | |

## 5. Containment log

| UTC time | Action (revoke, rotate, disable, block) | System | Who | Verified by |
|---|---|---|---|---|
| | | | | |

## 6. Evidence preserved

| Source | Window exported | Export location (restricted store path) | Exported (UTC) | Retention deadline it beat |
|---|---|---|---|---|
| Supabase `edge_logs` (7+ daily files, `breach-containment-recipes.md` § 1) | | | | 7 days |
| Supabase `auth_logs`, `auth_audit_logs` | | | | 7 days |
| Supabase `postgres_logs`, `function_edge_logs`, `storage_logs` | | | | 7 days |
| `SHA256SUMS` hash of the Supabase export | | | | |
| GCP `_Default` | | | | 30 days |
| GCP `_Required` | | | | 400 days |
| Sentry | | | | 90 / 30 days |
| CloudTrail | | | | 90 days |
| Vercel | | | | |
| Other | | | | |

## 7. Scope

| Question | Answer | Evidence |
|---|---|---|
| Access path (how the data was reached) | | |
| Exposure window (start, end) | | |
| Data categories (names only, never content) | | |
| Secured? (encryption and key status) | | |
| Acquired? (or reliable evidence it was not) | | |
| Third-party recipient, if known | | |
| Total affected people | | |
| Affected people by state (unknown counted in every state) | | |
| People with insufficient contact information | | |
| Affected-person export (restricted store path) | | |

## 8. Determinations

One row per regime. Write the reasoning, not only the answer.

| Regime | Reportable? | Reasoning, with the decision-tree step that decided it | Decided by, when |
|---|---|---|---|
| HBNR | | | |
| NV | | | |
| CT (including the risk-of-harm analysis, even if not relied on) | | | |
| WA (including the risk-of-harm analysis, even if not relied on) | | | |
| CA | | | |
| Other: | | | |

## 9. Law-enforcement delay

| Field | Entry |
|---|---|
| Requested? | |
| Agency and official (name, title, badge) | |
| Oral or written; date | |
| Period requested | |
| Written statement received (date) | |
| Delay ends (oral: 30 days after the statement unless written) | |
| Cleared to notify (date, how) | |

## 10. Reasons for any delay

16 CFR 318.4(c) puts the burden on us. One line per day that passed without notice after the facts
were sufficient to send one.

| Date | Why notice was not sent that day |
|---|---|
| | |

## 11. Notices sent

| UTC time | Recipient | Channel | Template version | Count sent | Count delivered | Bounced → substitute | Proof (message ids, receipts, acks, confirmation number) | Approved by |
|---|---|---|---|---|---|---|---|---|
| | | | | | | | | |

## 12. Processor correspondence

| Processor | Notice received (UTC) | Acknowledged (UTC) | Our questions sent | Answers received | Notes |
|---|---|---|---|---|---|
| | | | | | |

## 13. Regulator follow-up

| Date | Regulator | Question | Our answer (date) |
|---|---|---|---|
| | | | |

## 14. Closure and review

| Field | Entry |
|---|---|
| Root cause | |
| Fix tickets (ids only) | |
| Runbook changes made | |
| FTC annual log entry needed? (only if not filed at notice time) | |
| Closed (UTC) and by whom | |
| Retain until (at least 6 years after closure) | |
