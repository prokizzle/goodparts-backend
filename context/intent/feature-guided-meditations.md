# Feature: Guided Meditations

## What

Each app has its own library of guided meditation and course content. Signed-in users
of that app share its library; courses and personal practice history stay separate between apps. The
library holds meditations (each with a title, theme, duration, cover art, narrator,
mantra, and optional ambient audio), the ordered audio segments some meditations are
built from (introduction, body, rescue, closing), and courses that group meditations into
a sequence.

Against that shared library, each user keeps their own private material: written
reflections tied to a particular lesson, optionally tagged with the moods they felt, and a
history of the meditation sessions they have completed, including how long each session
lasted and whether they finished it.

The two halves have opposite sharing rules. The library is common property — readable by
everyone, editable by nobody using the app. Reflections and session history are strictly
personal — visible only to the user who created them, and never attributable to anyone
else.

The library content itself was carried over from a predecessor product rather than being
authored fresh here.

## Why

Journaling asks a lot of a person in a hard moment. Guided meditation gives them somewhere
to go that requires nothing of them but listening — a lower-effort way to stay engaged with
their inner work on the days when writing or speaking is too much. Courses turn scattered
sessions into a path with a beginning and an end, which is what makes a practice stick.

Reflections matter because the value is not the audio, it is what surfaced during it.
Letting someone write down what came up, and see it later next to the lesson that prompted
it, turns a passive listen into something that accumulates. Session history exists so
progress is visible: people continue practices they can see themselves doing.

The privacy split is the whole trust proposition. Content is a catalog and behaves like
one; what a person wrote after sitting with a meditation, and how often they needed to,
is among the most sensitive material the product holds and is treated accordingly.

Bringing the library across from the earlier product means existing users kept the
content they already valued instead of starting from an empty shelf.

## Acceptance Criteria

- [x] Any signed-in user can browse and read the shared meditations, their audio segments,
      and the courses that group them.
- [x] A visitor who is not signed in cannot read the shared library at all.
- [x] No user can add to, edit, or remove shared library content from the app.
- [x] A user can write a reflection against a lesson, optionally tagging the moods they
      felt.
- [x] A user sees only their own reflections and never another user's, even for the same
      lesson.
- [x] A user cannot create a reflection or a session that is attributed to another user.
- [x] A user cannot set or alter the recorded time of their own reflections or sessions,
      so their history cannot be backdated.
- [x] A user can record a completed meditation session with its duration and whether it
      was finished.
- [x] Reporting the same finished session twice is a no-op, so practice time is never
      double-counted.
- [x] A user cannot alter the identity a session was recorded under after the fact.
- [x] A user's own reflections and sessions reach their device as they change, and a user
      never receives another user's changes.

- Separate apps do not show each other’s catalog or personal practice history.

## Related

- [Separate Meditation Catalogs](../decisions/014-separate-meditation-catalogs.md)

- [Project Intent](project-intent.md)
- [Decision: Database as Authority](../decisions/002-database-as-authority.md)
- [Pattern: Security-Definer RPC](../knowledge/patterns/security-definer-rpc.md)

## Status

- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Active (already implemented)
