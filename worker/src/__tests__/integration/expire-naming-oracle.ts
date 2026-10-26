import type { ExpiryInsight } from "../../names/expire-insights-naming.ts";

/**
 * Postgres as the oracle for `public.expire_insights_naming` (GOO-1144 PR3): each case is one
 * insight of a scratch user, the function runs with the case's name, and the answer is whether it
 * expired that insight. All inside one transaction that is rolled back, so nothing is left behind.
 * A sealed-only value is stood for by bytes in the sealed shape the CHECKs ask for: the function
 * reads only whether the value is there. Synthetic names only.
 */

export interface ExpiryCase extends ExpiryInsight {
  readonly name: string | null;
}

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql, as the integration suites pass it.
type Db = any;

/** 31 bytes in the sealed shape for key_version 1: version byte 1, then the version, big-endian. */
const SEALED_STANDIN = Buffer.concat([Buffer.from([1, 0, 1]), Buffer.alloc(28)]);

class Rollback extends Error {}

export async function pgExpires(db: Db, userId: string, cases: readonly ExpiryCase[]): Promise<boolean[]> {
  const answers: boolean[] = [];
  await db
    .begin(async (tx: Db) => {
      for (const c of cases) {
        const sealed = c.titleSealed || c.bodySealed;
        const [row] = await tx`
          insert into public.insights (user_id, type, title, body, title_enc, body_enc, key_version)
          values (${userId}::uuid, 'pattern', ${c.title}, ${c.body},
                  ${c.titleSealed ? SEALED_STANDIN : null}, ${c.bodySealed ? SEALED_STANDIN : null},
                  ${sealed ? 1 : null})
          returning id
        `;
        await tx`select public.expire_insights_naming(${userId}::uuid, ${c.name})`;
        const [after] = await tx`select expires_at is not null as expired from public.insights where id = ${row.id}`;
        answers.push(after.expired === true);
        await tx`delete from public.insights where id = ${row.id}`;
      }
      throw new Rollback();
    })
    .catch((err: unknown) => {
      if (!(err instanceof Rollback)) throw err;
    });
  return answers;
}
