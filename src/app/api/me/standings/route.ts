import { getDb } from "@/lib/db";
import { getMyStandings } from "@/lib/epgp/my-standings";
import { getSession } from "@/lib/session";

// The signed-in member's own EP / GP / priority, polled by the Live Bids
// page's "Your standing" strip. Session-gated, 401 JSON (fetched by client
// code, never a redirect), and never cached: the point is to show the
// number right after a won item charges GP.
export async function GET() {
  const session = await getSession();
  if (!session) return Response.json({ error: "Not signed in." }, { status: 401, headers: { "Cache-Control": "no-store" } });
  return Response.json(await getMyStandings(await getDb(), session.user.id), { headers: { "Cache-Control": "no-store" } });
}
