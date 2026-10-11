# Deletion response template (GOO-902)

The reply sent when we confirm an account deletion, whether the person deleted in the app and asked
for confirmation or made a verified deletion request. It states only what we can stand behind:

- **Dates come only from verified retention.** The one date in the template is the backup roll-off
  date, computed from Supabase's verified backup configuration
  (`backend/context/knowledge/vendor-erasure-coverage.md`, "Backup roll-off date"). Every other
  vendor is named without a date, because its retention is either "until we delete it" (and we have)
  or unverified. Never add a date for a vendor the coverage table marks unverified.
- **Recompute before sending** if the coverage table's backup section has changed.
- **Fill only the bracketed slots.** Change nothing else without App Compliance (GRK).

## Computing the slots

- `[DELETION DATE]`: the date the account was deleted (`rights_requests` record, or the deletion
  time the app recorded), in the person's time zone if known, else UTC.
- `[BACKUP ROLL-OFF DATE]`: `[DELETION DATE]` + 8 days (7 daily backups kept, PITR off, plus one day
  of schedule drift). If the coverage table no longer says 7 daily backups with PITR off, stop and
  recompute.
- `[APPS]`: the apps the account was used with that this deletion covered (the shared account spans
  GoodParts, BecomingOne, Shanks Awareness Training and Simple Rituals data saved to it).

Before sending, check that the account's `revenuecat_subscriber` row in `deletion_register` is
confirmed. The subscription sentence says a web subscription "was cancelled", which is true only
after that erasure lands. If the row is still pending, wait for the drain to confirm it rather than
changing the wording; any other wording needs App Compliance's review first.

## Template

> Subject: Your Feeling Mindful account has been deleted
>
> Hello,
>
> We deleted your Feeling Mindful account and the data saved to it on [DELETION DATE]. This covers
> what you saved through [APPS].
>
> Here is what that means:
>
> - Your journal, recordings, transcripts and everything derived from them are gone from our
>   database and storage.
> - Our database provider keeps backup copies for a short time. Your data will be gone from those
>   backups by [BACKUP ROLL-OFF DATE].
> - We asked the services that held data linked to your account to delete it: our transcription
>   service (any recordings and transcripts it still held), our analytics service, and our
>   subscription service.
> - Deleting your account doesn't cancel an App Store or Google Play subscription. Cancel it in your
>   device's subscription settings. A web subscription was cancelled with your account.
> - Some records are kept by other parties under their own rules: payment and purchase records
>   held by the App Store, Google Play or Stripe, and error reports already sent to our
>   error-monitoring service, which are removed when that service's retention period ends. We filter
>   these reports to leave out your journal content.
> - We keep a record that you asked for deletion and what we deleted, without any journal content,
>   so we can show we honoured your request. Our privacy policy explains how long we keep it.
>
> Data an app keeps in its own storage on your device, or a separate cloud sync inside BecomingOne or
> Simple Rituals, is not part of this account and is not affected. You can delete it from inside that
> app, or reply to this email and we will help.
>
> If you have questions, reply to this email or write to privacy@feelingmindful.com.
>
> Feeling Mindful

## BecomingOne requests

A deletion that covers BecomingOne also needs the Sentry and Expo notices in
`apps/goodparts-web/GOO-654-LAUNCH.md` ("BecomingOne deletion requests: notify Sentry and
Expo", BOI-35). Send them before this reply.

## What the template deliberately does not say

- No date for any vendor other than the database backups: those retention periods are unverified.
  The one exception in waiting is AssemblyAI. Its Data Controls TTL is 1 day for requests from
  2026-10-11 (GOO-1056), but the template still gives no date for it. The transcription sentence
  is true as it stands, and adding a date is new wording that needs App Compliance.
- No vendor names beyond the categories the privacy policy already uses, so the reply cannot drift
  from the published recipient list.
- No identifiers of any kind.
- No period for the record of the request and what we deleted. /privacy keeps the record of what
  we deleted for 5 years after deletion, but longer while a service provider has not confirmed its
  deletion, and keeps the request record on a different clock (24 months, then a minimal record
  until 5 years after the request closed). "For up to 5 years" would be wrong in both cases.
