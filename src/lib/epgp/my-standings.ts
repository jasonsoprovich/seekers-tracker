import { eq } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/d1";

import { characters, players } from "@/db";
import { getStandingsForPlayers } from "@/lib/epgp/standings";

// The signed-in member's own EP / GP / priority, one row per player account
// they own (almost always one). Shared by the Live Bids page's server render
// and GET /api/me/standings, which the page polls so the number stays current
// through a raid (a won item charges GP and drops priority mid-raid).
//
// Reads the materialized player_epgp_totals directly, never the 10s
// whole-table standings cache, so a fresh GP charge shows on the next fetch.
export type MyStanding = {
  playerId: number;
  name: string;
  ep: number;
  gp: number;
  priorityRating: number;
};

export type MyStandingsSnapshot = { standings: MyStanding[]; at: number };

export async function getMyStandings(db: ReturnType<typeof drizzle>, userId: string): Promise<MyStandingsSnapshot> {
  const at = Date.now();
  const owned = await db
    .select({ id: players.id, displayName: players.displayName, mainName: characters.name })
    .from(players)
    .leftJoin(characters, eq(characters.id, players.mainCharacterId))
    .where(eq(players.userId, userId))
    .orderBy(players.displayName, players.id);
  if (owned.length === 0) return { standings: [], at };

  const standings = await getStandingsForPlayers(
    db,
    owned.map((p) => p.id),
  );
  const out: MyStanding[] = [];
  for (const p of owned) {
    const s = standings.get(p.id);
    // An account with no ledger history has no standings row; nothing useful
    // to show for bidding, so leave it out.
    if (!s) continue;
    out.push({ playerId: p.id, name: p.mainName ?? p.displayName, ep: s.ep, gp: s.gp, priorityRating: s.priorityRating });
  }
  return { standings: out, at };
}
