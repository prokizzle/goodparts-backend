import { MIN_FIELD_BYTES } from "../crypto/field.ts";

/**
 * octet_length of a sealed empty json array, `[]` (GOO-1130). AES-GCM keeps the plaintext's
 * length, so a sealed value is MIN_FIELD_BYTES plus its plaintext's bytes, and every non-empty
 * array (`to_jsonb(text[])::text` or JSON.stringify) seals longer. A query can then keep the rows
 * whose sealed list may hold an entry by length alone, without reading content: a superset that
 * the opened rows are filtered on after. The test is `<>`, not `>`: a copy shorter than a sealed
 * `[]` is malformed, and must still reach the opener and its plaintext fallback.
 */
export const SEALED_EMPTY_ARRAY_BYTES = MIN_FIELD_BYTES + Buffer.byteLength("[]");
