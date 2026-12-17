"use client";

import { useMemo, useState } from "react";

import type { RaidLoot } from "@/lib/epgp/raids";
import { ItemLink } from "@/components/items/ItemLink";
import { BID_STATUS_CLASS, BID_STATUS_LABEL, BID_STATUS_TITLE } from "@/lib/epgp/bid-status";

const TIER_RANK: Record<string, number> = { "High Bid": 4, "Medium Bid": 3, "Low Bid": 2, "Alt Loot": 1 };


// The raid detail page's Loot table, with each item row expandable to the
// full bid list + priorities behind the win (post-live-test-1 LT-18) — so
// members can review a past raid's loot decisions without leaving the page.
export function RaidLootTable({ loot, timeZone }: { loot: RaidLoot[]; timeZone: string }) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  const timeFmt = useMemo(
    () => new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit" }),
    [timeZone],
  );

  function toggle(id: number) {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div className="mt-3 overflow-x-auto rounded-lg border border-border">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-border text-[11px] uppercase tracking-wide text-neutral-500">
          <tr>
            <th className="px-3 py-2 font-medium">Item</th>
            <th className="px-3 py-2 font-medium">Winner</th>
            <th className="px-3 py-2 font-medium">Bid</th>
            <th className="px-3 py-2 font-medium text-right">GP</th>
            <th className="px-3 py-2 font-medium">Time</th>
            <th className="px-3 py-2 font-medium">Note</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {loot.map((l) => {
            const isOpen = open.has(l.lootEventId);
            const hasBids = l.bids.length > 0;
            const cancelled = l.bids.filter((b) => b.status === "retracted").length;
            const winners = l.winners.length ? l.winners : [{ characterName: "—", tier: "—", gp: null, note: null }];
            const ranked = [...l.bids].sort((a, b) => {
              if (a.status === "won" && b.status !== "won") return -1;
              if (b.status === "won" && a.status !== "won") return 1;
              // Cancelled bids go last — they never competed for the item.
              if (a.status === "retracted" && b.status !== "retracted") return 1;
              if (b.status === "retracted" && a.status !== "retracted") return -1;
              const rank = (TIER_RANK[b.tier] ?? 0) - (TIER_RANK[a.tier] ?? 0);
              if (rank !== 0) return rank;
              return (b.prioritySnapshot ?? -Infinity) - (a.prioritySnapshot ?? -Infinity);
            });
            return (
              <tr key={l.lootEventId}>
                <td colSpan={6} className="p-0">
                  {/* div, not button: the item name can be a link when item tooltips are on, and a link can't nest in a button. */}
                  <div
                    role="button"
                    tabIndex={hasBids ? 0 : -1}
                    aria-expanded={hasBids ? isOpen : undefined}
                    onClick={() => hasBids && toggle(l.lootEventId)}
                    onKeyDown={(e) => {
                      if (hasBids && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        toggle(l.lootEventId);
                      }
                    }}
                    className={`flex w-full items-center px-3 py-2 text-left ${hasBids ? "cursor-pointer hover:bg-neutral-900/40" : "cursor-default"}`}
                  >
                    <span className="flex-[2] font-medium">
                      <span className="mr-1 text-[10px] text-neutral-500">{hasBids && isOpen ? "▾" : "▸"}</span>
                      <ItemLink name={l.itemName} itemId={l.itemId} />
                      {hasBids && (
                        <span className="ml-2 whitespace-nowrap text-[11px] font-normal text-neutral-500">
                          {l.bids.length - cancelled} bids{cancelled > 0 ? ` · ${cancelled} cancelled` : ""}
                        </span>
                      )}
                    </span>
                    <span className="flex-[2] space-y-1">
                      {winners.map((winner, index) => <span key={index} className={winner.characterName === "—" ? "text-neutral-600" : "block"}>{winner.characterName}</span>)}
                    </span>
                    <span className="flex-1 space-y-1 text-neutral-400">
                      {winners.map((winner, index) => <span key={index} className="block">{winner.tier}</span>)}
                    </span>
                    <span className="w-14 space-y-1 text-right tabular-nums">
                      {winners.map((winner, index) => <span key={index} className="block">{winner.gp !== null ? Math.round(winner.gp) : "—"}</span>)}
                    </span>
                    <span className="w-24 pl-3 tabular-nums text-neutral-400">{timeFmt.format(l.occurredAt)}</span>
                    <span className="flex-[2] space-y-1 pl-3 text-neutral-500">
                      {winners.map((winner, index) => <span key={index} className="block">{winner.note ?? ""}</span>)}
                    </span>
                  </div>

                  {isOpen && (
                    <div className="border-t border-border bg-neutral-950/40 px-3 py-2 pl-8">
                      {ranked.length === 0 ? (
                        <p className="text-xs text-neutral-500">No bids recorded for this drop.</p>
                      ) : (
                        <table className="w-full max-w-lg text-left text-xs">
                          <thead className="text-[10px] uppercase tracking-wide text-neutral-600">
                            <tr>
                              <th className="py-1 pr-4 font-medium">Character</th>
                              <th className="py-1 pr-4 font-medium">Bid</th>
                              <th className="py-1 pr-4 font-medium">Priority</th>
                              <th className="py-1 font-medium">Result</th>
                            </tr>
                          </thead>
                          <tbody>
                            {ranked.map((b, j) => (
                              <tr key={j}>
                                <td className="py-1 pr-4 text-neutral-300">{b.characterName}</td>
                                <td className={`py-1 pr-4 ${b.status === "retracted" ? "text-neutral-600 line-through" : "text-neutral-400"}`}>{b.tier}</td>
                                <td className="py-1 pr-4 tabular-nums text-neutral-400">
                                  {b.prioritySnapshot != null ? b.prioritySnapshot.toFixed(4) : "—"}
                                </td>
                                <td className={`py-1 ${BID_STATUS_CLASS[b.status]}`} title={BID_STATUS_TITLE[b.status]}>
                                  {BID_STATUS_LABEL[b.status]}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
