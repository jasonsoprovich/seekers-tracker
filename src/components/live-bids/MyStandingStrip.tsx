"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { MyStanding } from "@/lib/epgp/my-standings";

// "Your standing" strip at the top of Live Bids: the viewer's own EP / GP /
// priority, so they can pick Low / Medium / High without switching to Your
// Characters mid-raid.
//
// It has to stay current: winning an item charges GP the moment the officer
// submits the round, which lowers priority right away. The officer app
// writes the GP first, then resolves the round on the board, so a newly
// resolved round is the cue to refetch. There's a second fetch a few
// seconds later in case the standings refresh trails the board, plus a slow
// background poll and a refetch when the tab regains focus or the socket
// reconnects. Each fetch is one indexed read of player_epgp_totals.

const POLL_MS = 60_000;
const FOLLOW_UP_MS = 4_000;
// How long the "changed" highlight and delta stay up after a change.
const CHANGE_HIGHLIGHT_MS = 5 * 60_000;

type Change = { prevPriority: number; at: number };

function relative(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

export function MyStandingStrip({
  initial,
  initialAt,
  resolvedSignature,
  connected,
  refreshTick,
  now,
}: {
  initial: MyStanding[];
  initialAt: number;
  // Changes whenever a round becomes resolved (or a resolved round is
  // replaced), which is when a GP charge may have landed.
  resolvedSignature: string;
  connected: boolean;
  // Bumped by the page's Refresh button.
  refreshTick: number;
  now: number;
}) {
  const [standings, setStandings] = useState(initial);
  const [fetchedAt, setFetchedAt] = useState(initialAt);
  const [failed, setFailed] = useState(false);
  const [changes, setChanges] = useState<Record<number, Change>>({});
  const latest = useRef(initial);
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const resp = await fetch("/api/me/standings", { cache: "no-store" });
      if (!resp.ok) throw new Error(String(resp.status));
      const body = (await resp.json()) as { standings: MyStanding[]; at: number };
      const prev = new Map(latest.current.map((s) => [s.playerId, s]));
      const moved: Record<number, Change> = {};
      for (const s of body.standings) {
        const p = prev.get(s.playerId);
        if (p && Math.abs(p.priorityRating - s.priorityRating) >= 0.00005) {
          moved[s.playerId] = { prevPriority: p.priorityRating, at: body.at };
        }
      }
      if (Object.keys(moved).length) setChanges((c) => ({ ...c, ...moved }));
      latest.current = body.standings;
      setStandings(body.standings);
      setFetchedAt(body.at);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
    }
  }, []);

  // A round resolved: refetch now, and again shortly after.
  const firstSignature = useRef(resolvedSignature);
  useEffect(() => {
    if (resolvedSignature === firstSignature.current) return;
    firstSignature.current = resolvedSignature;
    void load();
    const t = setTimeout(() => void load(), FOLLOW_UP_MS);
    return () => clearTimeout(t);
  }, [resolvedSignature, load]);

  // Refresh button. load() only sets state after its fetch resolves.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async fetch; state is set after the await, not synchronously
    if (refreshTick > 0) void load();
  }, [refreshTick, load]);

  // Socket came back after a drop: frames may have been missed.
  const wasConnected = useRef(connected);
  useEffect(() => {
    if (connected && !wasConnected.current) void load();
    wasConnected.current = connected;
  }, [connected, load]);

  // Background poll while the tab is visible, plus a refetch on focus.
  useEffect(() => {
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  if (standings.length === 0) return null;

  return (
    <section aria-labelledby="my-standing-heading" className="mb-4 rounded-xl border border-border bg-neutral-900/30">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-border px-4 py-2">
        <h2 id="my-standing-heading" className="text-sm font-semibold text-neutral-200">
          Your standing
        </h2>
        <span className="ml-auto text-xs text-neutral-500" aria-live="polite">
          {failed ? <span className="text-amber-400">Couldn&apos;t update — showing {relative(fetchedAt, now)}</span> : <>updated {relative(fetchedAt, now)}</>}
        </span>
      </div>
      <div className="divide-y divide-border">
        {standings.map((s) => {
          const change = changes[s.playerId];
          const recent = change && now - change.at < CHANGE_HIGHLIGHT_MS;
          const delta = change ? s.priorityRating - change.prevPriority : 0;
          return (
            <div key={s.playerId} className="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
              {standings.length > 1 && <span className="min-w-0 flex-1 truncate font-medium text-neutral-200">{s.name}</span>}
              <dl className={`grid grid-cols-3 gap-x-6 gap-y-0.5 tabular-nums ${standings.length > 1 ? "" : "w-full sm:w-auto"}`}>
                <dt className="text-[11px] tracking-wide text-neutral-500 uppercase">EP</dt>
                <dt className="text-[11px] tracking-wide text-neutral-500 uppercase">GP</dt>
                <dt className="text-[11px] tracking-wide text-neutral-500 uppercase">Priority</dt>
                <dd className="font-mono text-lg font-semibold text-neutral-100">{s.ep.toFixed(2)}</dd>
                <dd className="font-mono text-lg font-semibold text-neutral-100">{s.gp.toFixed(2)}</dd>
                <dd className={`-mx-1 rounded px-1 font-mono text-lg font-semibold text-emerald-400 transition-colors ${recent ? "bg-amber-500/15" : ""}`}>
                  {s.priorityRating.toFixed(4)}
                </dd>
              </dl>
              {recent && (
                <span className="text-xs text-amber-300">
                  Priority {delta < 0 ? "dropped" : "rose"} {Math.abs(delta).toFixed(4)} (was {change.prevPriority.toFixed(4)}) · {relative(change.at, now)}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
