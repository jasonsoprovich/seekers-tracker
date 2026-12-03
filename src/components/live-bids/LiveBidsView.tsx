"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { ItemLink } from "@/components/items/ItemLink";
import { MyStandingStrip } from "@/components/live-bids/MyStandingStrip";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import type { MyStanding } from "@/lib/epgp/my-standings";

// Mirrors BidsPanel.tsx's own tier ordering (seekers-epgp-parser) — the
// live view should rank bids the same way the officer's "Determine
// Winner" will, so "who's currently ahead" here matches what actually
// gets marked the winner at finalize.
const TIER_RANK: Record<string, number> = { "High Bid": 4, "Medium Bid": 3, "Low Bid": 2, "Alt Loot": 1 };

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 20_000;

type LiveBidTell = {
  characterName: string;
  tier: string;
  occurredAt: string;
  priorityRating: number | null;
};

type LiveStatus = "live" | "idle" | "resolved";
type CollectingDetail = "full" | "limited" | "none";

// PLAN.md §15, multi-officer (2026-08-30) + §16 resolved rounds
// (2026-09-01): during a raid, 1-10 officers each run their own parser app
// and collect bids for different items in parallel. The DO streams every
// open round at once plus recently-finalized ("resolved") rounds, each
// tagged with the officer running it; this view lays them out as an
// auto-sizing grid.
type RoundView = {
  itemName: string;
  // The copy of a duplicate-named item the officer app picked; null = look
  // the name up. Absent from an older DO build.
  itemId?: number | null;
  officerName: string;
  // In "limited"/"none" mode, a still-collecting round's `bids` is already
  // trimmed server-side to just this viewer's own linked characters (2026-
  // 09-23 post-live-test-1 feedback) — everyone else's stays hidden, same
  // as before. `bidCount` always carries the round's TRUE count, which is
  // what "limited" mode's "N bids received" text reads.
  bids: LiveBidTell[];
  bidCount: number;
  winners: LiveBidTell[];
  status: LiveStatus;
  lastSeenAt: number;
  startedAt: number;
};

type ServerMessage = { type: "state"; rounds: RoundView[]; collectingDetail: CollectingDetail };

type ConnectionStatus = "connecting" | "open" | "closed";

// Dismiss is per-viewer (leader, 2026-09-05: one member closing a card
// must not close it for everyone else watching), and since post-live-test-1
// LT-32 it's held SERVER-SIDE, per account:
//
//  - A **resolved** card's "Dismiss" POSTs to /api/live-bids/dismiss; the
//    Durable Object records it against this viewer's user id and filters
//    the round out of every frame it sends this account — so it stays
//    dismissed across a refresh and a DO eviction (plain localStorage
//    never managed that reliably), and everyone else keeps seeing it until
//    they dismiss it too or the round auto-clears at 12h. `pendingDismiss`
//    below is just an optimistic local hide for the ~1 frame between the
//    click and the broadcast that already excludes it.
//  - A **collecting** card's "Hide" is a local, session-only declutter for
//    a round that looks stuck — it never hits the server, resets on
//    refresh, and lifts automatically once the round resolves so the
//    winner still surfaces (`hiddenCollecting`).

function wsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/api/live-bids/ws`;
}

function sortedBids(bids: LiveBidTell[]): LiveBidTell[] {
  return bids.slice().sort((a, b) => {
    const rankDiff = (TIER_RANK[b.tier] ?? 0) - (TIER_RANK[a.tier] ?? 0);
    if (rankDiff !== 0) return rankDiff;
    return (b.priorityRating ?? -Infinity) - (a.priorityRating ?? -Infinity);
  });
}

function relativeTime(ms: number | null, now: number): string {
  if (ms === null) return "never";
  const deltaS = Math.max(0, Math.round((now - ms) / 1000));
  if (deltaS < 5) return "just now";
  if (deltaS < 60) return `${deltaS}s ago`;
  const deltaM = Math.round(deltaS / 60);
  if (deltaM < 60) return `${deltaM}m ago`;
  return `${Math.round(deltaM / 60)}h ago`;
}

function StatusPill({ status }: { status: LiveStatus }) {
  const map = {
    live: { text: "Live", cls: "bg-emerald-500/15 text-emerald-400" },
    idle: { text: "Idle", cls: "bg-neutral-700/40 text-neutral-400" },
    resolved: { text: "Resolved", cls: "bg-sky-500/15 text-sky-300" },
  } as const;
  const p = map[status];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${p.cls}`}>
      <span className={`h-1.5 w-1.5 rounded-full bg-current ${status === "live" ? "animate-pulse" : ""}`} />
      {p.text}
    </span>
  );
}

// canForceClear: the viewer holds epgp.liveBids.clear (officer/leader by
// default), resolved server-side by the page. Shows a per-card "Remove for
// everyone" — for a round no officer app is left to clear (2026-10-10, an
// instance crash left Ring of Nobility stuck on the board overnight).
export function LiveBidsView({
  canForceClear = false,
  myStandings = [],
  myStandingsAt,
}: {
  canForceClear?: boolean;
  // The viewer's own EP/GP/priority at page render; MyStandingStrip keeps
  // it current from there.
  myStandings?: MyStanding[];
  myStandingsAt: number;
}) {
  const confirm = useConfirm();
  const [forceClearError, setForceClearError] = useState<string | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>("connecting");
  const [rounds, setRounds] = useState<RoundView[]>([]);
  const [collectingDetail, setCollectingDetail] = useState<CollectingDetail>("full");
  const [now, setNow] = useState(() => Date.now());
  const [refreshing, setRefreshing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  // Resolved cards this viewer just dismissed — optimistic hide until the
  // server's next frame (which the dismiss POST triggers) drops the round
  // for this account anyway. See the comment block up top.
  const [pendingDismiss, setPendingDismiss] = useState<Set<string>>(() => new Set());
  // Collecting cards hidden with "Hide" — local + session-only, lifts on
  // resolve or when the round leaves the board.
  const [hiddenCollecting, setHiddenCollecting] = useState<Set<string>>(() => new Set());
  // Resolved cards render collapsed (winner line only) until the viewer
  // opens them — the point of the board is watching what's live, not
  // re-reading finished rounds. Collecting cards are always expanded.
  const [openBids, setOpenBids] = useState<Record<string, boolean>>({});
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectDelay = useRef(RECONNECT_BASE_MS);
  const socketRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, []);

  // Hydrate immediately on mount from the DO's REST snapshot, in parallel
  // with the WebSocket handshake — so navigating away and back shows the
  // open + resolved rounds right away instead of a blank "Connecting…"
  // gap while the socket comes up.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/live-bids/state")
      .then((r) => (r.ok ? r.json() : null))
      .then((raw) => {
        const msg = raw as ServerMessage | null;
        if (!cancelled && msg?.type === "state") {
          setRounds((cur) => (cur.length === 0 ? msg.rounds : cur));
          setCollectingDetail(msg.collectingDetail ?? "full");
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    function connect() {
      if (cancelled) return;
      setConnection("connecting");
      const socket = new WebSocket(wsUrl());
      socketRef.current = socket;

      socket.addEventListener("open", () => {
        if (cancelled) return;
        setConnection("open");
        reconnectDelay.current = RECONNECT_BASE_MS;
      });

      socket.addEventListener("message", (event) => {
        try {
          const msg = JSON.parse(event.data) as ServerMessage;
          if (msg.type === "state") {
            setRounds(msg.rounds);
            setCollectingDetail(msg.collectingDetail ?? "full");
          }
        } catch {
          // ignore a malformed frame rather than tearing down the socket
        }
      });

      socket.addEventListener("close", () => {
        if (cancelled) return;
        setConnection("closed");
        const delay = reconnectDelay.current;
        reconnectDelay.current = Math.min(delay * 2, RECONNECT_MAX_MS);
        reconnectTimer.current = setTimeout(connect, delay);
      });

      socket.addEventListener("error", () => socket.close());
    }

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      socketRef.current?.close();
    };
  }, []);

  async function onRefresh() {
    setRefreshing(true);
    setRefreshTick((t) => t + 1);
    try {
      const resp = await fetch("/api/live-bids/state");
      if (resp.ok) {
        const msg = (await resp.json()) as ServerMessage;
        if (msg.type === "state") {
          setRounds(msg.rounds);
          setCollectingDetail(msg.collectingDetail ?? "full");
        }
      }
    } catch {
      // leave the current view as-is on a failed refresh
    } finally {
      setRefreshing(false);
    }
  }

  // "Clear all" (2026-09-10): dismiss every resolved card for this viewer
  // in one call — same per-account semantics as a single Dismiss.
  function onDismissAllResolved() {
    const resolvedNames = rounds.filter((r) => r.status === "resolved").map((r) => r.itemName);
    if (resolvedNames.length === 0) return;
    setPendingDismiss((prev) => new Set([...prev, ...resolvedNames]));
    fetch("/api/live-bids/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ all: true }),
    }).catch(() => {
      setPendingDismiss((prev) => {
        const next = new Set(prev);
        for (const n of resolvedNames) next.delete(n);
        return next;
      });
    });
  }

  function onDismiss(itemName: string, status: LiveStatus) {
    if (status !== "resolved") {
      // Collecting-round "Hide" — local declutter only, never hits the
      // server, resets on refresh, lifts on resolve.
      setHiddenCollecting((prev) => new Set(prev).add(itemName));
      return;
    }
    // Resolved "Dismiss" — per-account, server-side (LT-32). Optimistically
    // hide now; the broadcast this POST triggers already excludes it for
    // this account, and pruneHidden below hands off from optimistic to
    // server-authoritative once that frame lands.
    setPendingDismiss((prev) => new Set(prev).add(itemName));
    fetch("/api/live-bids/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemName }),
    }).catch(() => {
      // Network failed — let the card come back rather than lie that it's gone.
      setPendingDismiss((prev) => {
        const next = new Set(prev);
        next.delete(itemName);
        return next;
      });
    });
  }

  // "Remove for everyone" — deletes the round on the server for every
  // viewer (the DO's /clear). The broadcast that follows drops the card, so
  // nothing optimistic here; a failure is shown instead.
  async function onForceClear(itemName: string) {
    const ok = await confirm({
      title: "Remove for everyone?",
      message: `Takes "${itemName}" off the Live Bids board for every viewer. Nothing is recorded and no GP is charged. If an officer's app is still collecting this item, it may put the card back — have them Discard the round first.`,
      confirmLabel: "Remove for everyone",
      danger: true,
    });
    if (!ok) return;
    setForceClearError(null);
    try {
      const resp = await fetch("/api/live-bids/force-clear", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemName }),
      });
      if (!resp.ok) {
        const body = (await resp.json().catch(() => null)) as { error?: string } | null;
        setForceClearError(body?.error ?? `Couldn't remove "${itemName}" (HTTP ${resp.status}).`);
      }
    } catch {
      setForceClearError(`Couldn't remove "${itemName}" — network error.`);
    }
  }

  // Keep the two local hide-sets honest against the latest server frame:
  //  - pendingDismiss: drop an entry once its round is no longer on the
  //    board as "resolved" — either the server has filtered it out for this
  //    account (dismiss confirmed) or the same item re-dropped (now
  //    collecting, and the server cleared the dismissal too, so show it).
  //  - hiddenCollecting: lift once the round resolves (surface the winner)
  //    or leaves the board.
  useEffect(() => {
    const onBoard = new Map(rounds.map((r) => [r.itemName, r.status] as const));
    // eslint-disable-next-line react-hooks/set-state-in-effect -- prunes against each server frame; returns prev when nothing changed
    setPendingDismiss((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set([...prev].filter((n) => onBoard.get(n) === "resolved"));
      return next.size === prev.size ? prev : next;
    });
    setHiddenCollecting((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set([...prev].filter((n) => onBoard.get(n) !== undefined && onBoard.get(n) !== "resolved"));
      return next.size === prev.size ? prev : next;
    });
  }, [rounds]);

  // Keep active rounds first, in the order they opened (startedAt never
  // changes while a round is collecting), so a card holds its slot until it
  // closes — sorting on lastSeenAt made every bid/heartbeat shuffle the grid.
  // Resolved cards follow, newest-finalized first (for a resolved round the
  // server sends resolvedAt as lastSeenAt), and the grid preserves this DOM
  // order across columns.
  const visibleRounds = useMemo(() => {
    return rounds
      .filter((r) => r.status === "resolved" ? !pendingDismiss.has(r.itemName) : !hiddenCollecting.has(r.itemName))
      .sort((a, b) => {
        const aResolved = a.status === "resolved";
        const bResolved = b.status === "resolved";
        if (aResolved !== bResolved) return aResolved ? 1 : -1;
        const byTime = aResolved ? b.lastSeenAt - a.lastSeenAt : a.startedAt - b.startedAt;
        return byTime || a.itemName.localeCompare(b.itemName);
      });
  }, [rounds, pendingDismiss, hiddenCollecting]);

  // Every resolved round (dismissed ones included — a dismissed win still
  // charged GP). Changes when a round resolves, which is MyStandingStrip's
  // cue to refetch.
  const resolvedSignature = useMemo(
    () =>
      rounds
        .filter((r) => r.status === "resolved")
        .map((r) => `${r.itemName}@${r.lastSeenAt}`)
        .sort()
        .join("|"),
    [rounds],
  );

  const liveCount = visibleRounds.filter((r) => r.status === "live").length;
  const resolvedCount = visibleRounds.filter((r) => r.status === "resolved").length;

  let pill: { text: string; cls: string };
  if (connection !== "open") {
    pill = { text: connection === "connecting" ? "Connecting…" : "Reconnecting…", cls: "bg-amber-500/15 text-amber-400" };
  } else if (visibleRounds.length === 0) {
    pill = { text: "No live rounds", cls: "bg-neutral-700/40 text-neutral-400" };
  } else {
    const parts: string[] = [];
    if (liveCount) parts.push(`${liveCount} live`);
    if (resolvedCount) parts.push(`${resolvedCount} resolved`);
    if (!liveCount && !resolvedCount) parts.push("idle");
    pill = { text: parts.join(" · "), cls: liveCount ? "bg-emerald-500/15 text-emerald-400" : "bg-neutral-700/40 text-neutral-400" };
  }

  return (
    <div>
      <MyStandingStrip
        initial={myStandings}
        initialAt={myStandingsAt}
        resolvedSignature={resolvedSignature}
        connected={connection === "open"}
        refreshTick={refreshTick}
        now={now}
      />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${pill.cls}`}>
          <span className="h-1.5 w-1.5 rounded-full bg-current" />
          {pill.text}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {resolvedCount > 0 && (
            <button
              type="button"
              onClick={onDismissAllResolved}
              title="Hides every finalized card for your account — live rounds stay. Everyone else keeps seeing them until they clear too."
              className="rounded-md border border-field px-3 py-1 text-xs font-medium text-neutral-300 transition-colors hover:bg-neutral-900/60"
            >
              Clear {resolvedCount} resolved
            </button>
          )}
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className="rounded-md border border-field px-3 py-1 text-xs font-medium text-neutral-300 transition-colors hover:bg-neutral-900/60 disabled:opacity-60"
          >
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      {forceClearError && (
        <p role="alert" className="mb-4 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">
          {forceClearError}
        </p>
      )}

      {visibleRounds.length === 0 ? (
        <div className="rounded-lg border border-border px-3 py-6 text-center text-sm text-neutral-500">
          &quot;No live bid rounds right now — this fills in the moment an officer starts collecting tells.&quot;
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
          {visibleRounds.map((round) => {
            const ranked = sortedBids(round.bids);
            const resolved = round.status === "resolved";
            const showLiveBids = resolved || collectingDetail === "full";
            const showBidCount = !resolved && collectingDetail === "limited";
            const winnerNames = new Set(round.winners.map((w) => w.characterName.toLowerCase()));
            // Collecting rounds: always show the table. Resolved rounds:
            // collapsed unless the viewer opened this one.
            const showTable = !resolved || openBids[round.itemName];
            return (
              <article
                key={round.itemName}
                className={`flex w-full flex-col rounded-xl border ${
                  resolved ? "border-sky-500/25 bg-sky-500/[0.03]" : "border-border bg-neutral-900/30"
                }`}
              >
                <header className="border-b border-border px-4 py-3">
                  <div className="flex items-start gap-2">
                    <h2 className="min-w-0 flex-1 truncate text-base font-semibold text-neutral-100" title={round.itemName}>
                      <ItemLink name={round.itemName} itemId={round.itemId} />
                    </h2>
                    <StatusPill status={round.status} />
                  </div>
                  {/* 2026-09-23: shown in every visibility mode now, not just
                      "full"/resolved — the collecting officer's name isn't
                      sensitive, and members asked to see who's taking bids
                      while a round is still open. */}
                  <div className="mt-1 flex flex-wrap items-baseline gap-x-2 text-xs text-neutral-500">
                    <span>collected by {round.officerName}</span>
                    <span className="ml-auto">
                      {resolved ? "finalized" : "updated"} {relativeTime(round.lastSeenAt, now)}
                    </span>
                    {!resolved && (
                    <button
                      type="button"
                      onClick={() => onDismiss(round.itemName, round.status)}
                      title="Declutters this card for you until it resolves or you refresh — the round keeps running for everyone else"
                      className="self-center rounded border border-field px-2 py-0.5 text-[11px] text-neutral-400 transition-colors hover:bg-neutral-900/60"
                    >
                      Hide
                    </button>
                    )}
                    {canForceClear && (
                      <button
                        type="button"
                        onClick={() => onForceClear(round.itemName)}
                        title="Officers: take this card off the board for every viewer — for a round nobody is left to finish (app crashed, instance went down). Records nothing."
                        className="self-center rounded border border-red-500/30 px-2 py-0.5 text-[11px] text-red-300 transition-colors hover:bg-red-500/10"
                      >
                        Remove for everyone
                      </button>
                    )}
                  </div>
                  {showBidCount && <p className="mt-2 text-sm text-neutral-300">{round.bidCount} bid{round.bidCount === 1 ? "" : "s"} received</p>}
                  {!resolved && collectingDetail === "none" && <p className="mt-2 text-sm text-neutral-300">Bidding is open.</p>}
                  {resolved && (
                    <div className="mt-2 flex items-center gap-2">
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-400">
                        WON
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm text-neutral-200">
                        {round.winners.length ? round.winners.map((w) => w.characterName).join(", ") : "—"}
                      </span>
                      <button
                        type="button"
                        onClick={() => onDismiss(round.itemName, round.status)}
                        title="Hides this resolved card for your account — stays hidden when you refresh, and clears on its own 12h after the round finalized. Everyone else keeps seeing it until they dismiss it too."
                        className="rounded border border-field px-2 py-0.5 text-[11px] text-neutral-400 transition-colors hover:bg-neutral-900/60"
                      >
                        Dismiss
                      </button>
                    </div>
                  )}
                </header>

                {/* 2026-09-23: in "limited"/"none" mode, the server already
                    trimmed `round.bids` down to just this viewer's own
                    linked characters — this is that, not a leak of anyone
                    else's bid. Lets a member confirm their own bid landed
                    without the round revealing who's ahead. */}
                {!resolved && collectingDetail !== "full" && ranked.length > 0 && (
                  <div className="border-t border-border px-4 py-3">
                    <p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-neutral-500">
                      Your bid{ranked.length === 1 ? "" : "s"}
                    </p>
                    <div className="space-y-1.5">
                      {ranked.map((b, i) => (
                        <div key={`${b.characterName}-${i}`} className="flex items-center gap-3 text-sm">
                          <span className="min-w-0 flex-1 truncate font-medium text-neutral-200">{b.characterName}</span>
                          <span className="text-neutral-400">{b.tier}</span>
                          <span className="tabular-nums text-neutral-400">
                            {b.priorityRating !== null ? b.priorityRating.toFixed(4) : "—"}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {resolved && ranked.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setOpenBids((o) => ({ ...o, [round.itemName]: !o[round.itemName] }))}
                    className="border-b border-border px-4 py-2 text-left text-xs font-medium text-neutral-400 transition-colors hover:bg-neutral-900/40"
                  >
                    {showTable ? "▾ Hide bids" : `▸ Show all ${ranked.length} bid${ranked.length === 1 ? "" : "s"}`}
                  </button>
                )}

                {showLiveBids && ranked.length === 0 ? (
                  <div className="px-4 py-6 text-center text-sm text-neutral-500">No bids{resolved ? " were recorded" : " yet"}.</div>
                ) : !showLiveBids || !showTable ? null : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead>
                        <tr className="border-b border-border text-[11px] uppercase tracking-wide text-neutral-500">
                          <th className="px-4 py-2 font-medium">Character</th>
                          <th className="px-4 py-2 font-medium">Bid</th>
                          <th className="px-4 py-2 font-medium">Prio</th>
                          <th className="px-4 py-2 font-medium">Time</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {ranked.map((b, i) => {
                          // Green (with a ✓) means "won" — only ever on a
                          // resolved round, after the officer has ended
                          // bidding and picked the winner. While a round is
                          // still collecting, the top-ranked row is just
                          // *leading* (amber) — it can still change, and a
                          // member shouldn't read it as "I won".
                          const isWinner = resolved && winnerNames.has(b.characterName.toLowerCase());
                          const isLeading = !resolved && i === 0;
                          return (
                            <tr
                              key={`${b.characterName}-${i}`}
                              className={
                                isWinner
                                  ? "bg-emerald-500/10"
                                  : isLeading
                                    ? "bg-amber-500/10"
                                    : "hover:bg-neutral-900/40"
                              }
                            >
                              <td className="px-4 py-2 font-medium">
                                {isWinner && <span className="mr-1 text-emerald-400">✓</span>}
                                {isLeading && (
                                  <span className="mr-1.5 rounded bg-amber-500/15 px-1 py-0.5 align-middle text-[10px] font-semibold uppercase tracking-wide text-amber-400">
                                    leading
                                  </span>
                                )}
                                {b.characterName}
                              </td>
                              <td className="px-4 py-2 text-neutral-400">{b.tier}</td>
                              <td className="px-4 py-2 tabular-nums text-neutral-400">
                                {b.priorityRating !== null ? b.priorityRating.toFixed(4) : "—"}
                              </td>
                              <td className="px-4 py-2 tabular-nums text-neutral-400">
                                {new Date(b.occurredAt).toLocaleTimeString()}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
