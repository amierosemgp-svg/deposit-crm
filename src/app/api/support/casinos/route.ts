import { sql } from "drizzle-orm";
import { myt, support } from "@/lib/support-api";

/** GET /api/support/casinos — the casinos this key can read. Doubles as a key check. */
export async function GET(request: Request) {
  return support(request, async ({ q, casinoId }) => ({
    casinos: await q(sql`
      select e.entity_id as casino_id, e.name, p.name as leader, e.status::text as status,
             ${myt(sql`now()`)} as server_time
        from entities e left join entities p on p.entity_id = e.parent_entity_id
       where e.entity_type = 'company' ${casinoId ? sql`and e.entity_id = ${casinoId}` : sql``}
       order by e.name`),
  }));
}
