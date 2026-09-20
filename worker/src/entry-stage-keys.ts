/** Ordered, user-visible worker stages. The app copy is generated; post-enrichment is separate. */
export const ENTRY_STAGE_KEYS = [
  "cleaning",
  "analyzing",
  "detecting_persons",
  "mapping",
] as const;
