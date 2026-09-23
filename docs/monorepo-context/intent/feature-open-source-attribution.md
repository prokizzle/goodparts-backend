# Feature: Open-Source Attribution and License Compliance

## What

GoodParts, BecomingOne and Shanks Awareness Training each carry an offline list of the
open-source software and fonts they bundle, with each package's license text and required
notices. The list is built from what the app actually installs. Simple Rituals, which is also
built for the App Store, shows no notices yet.

Every JavaScript package a surface installs must carry a license from an approved set,
unless someone has reviewed that exact package and license and recorded why. That rule does
not yet reach the native platform libraries, the server functions' own imports, container
images or the content pipeline's packages.

## Why

The repository is proprietary and its mobile apps ship as store binaries. A strong
copyleft dependency bundled into an app would put the whole app under that license, and
shipping attribution for packages the app no longer contains, or omitting ones it does, is
itself a license violation.

## Acceptance Criteria

- [x] GoodParts, BecomingOne and Shanks Awareness Training each show offline open-source
      notices for the libraries and fonts they bundle.
- [x] GoodParts, BecomingOne and Shanks Awareness Training cannot bundle a package or font
      whose notice is missing from their list.
- [ ] Simple Rituals shows offline open-source notices.
- [x] No JavaScript package arrives in any surface under a license outside the approved set
      without a recorded review of that package and license.
- [x] A reviewed exception applies only to the named package, its exact license and the
      surfaces the review covered.

## Related

- [Project Intent](project-intent.md)
- [Feature: BecomingOne Meditation](feature-becomingone.md)
- [Feature: Shanks Awareness Training](feature-shanks-awareness.md)
- [Decision: Root-Owned Mobile Notice Tooling](../decisions/006-root-mobile-notice-tooling.md)
- [Decision: Repository-Wide License Allowlist Gate](../decisions/010-license-allowlist-gate.md)
- [Decision: Bundle license notices in the native apps](../../apps/goodparts/context/decisions/027-bundled-license-notices.md)
  — the GoodParts app mesh's record of the notice screens
- [Decision: Bundled License Notices](../../apps/becomingone/context/decisions/019-bundled-license-notices.md)
  — the BecomingOne mesh
- [Decision: Bundled License Notices](../../apps/shanks-awareness/context/decisions/007-bundled-license-notices.md)
  — the Shanks Awareness Training mesh
- [Pattern: Generated Copy with a Check Mode](../knowledge/patterns/generated-copy-with-check.md)
- [Pattern: Fingerprint Extra Source for Root-Generated Native Content](../knowledge/patterns/fingerprint-extra-source.md)
- [Feature: Open-Source Licenses](../../apps/becomingone/context/intent/feature-open-source-licenses.md)
  — the BecomingOne mesh
- [Feature: Open-Source License Notices](../../apps/shanks-awareness/context/intent/feature-open-source-license-notices.md)
  — the Shanks Awareness Training mesh
- [Project Intent: GoodParts](../../apps/goodparts/context/intent/project-intent.md)
  — the GoodParts app mesh
- [Project Intent: BecomingOne](../../apps/becomingone/context/intent/project-intent.md)
  — the BecomingOne mesh
- [Project Intent: Shanks Awareness Training](../../apps/shanks-awareness/context/intent/project-intent.md)
  — the Shanks Awareness Training mesh

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
