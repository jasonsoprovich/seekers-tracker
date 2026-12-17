// Display labels for bids.status. 'retracted' is what the officer app records
// for a bid the bidder cancelled ("cancel my bid") before the winner was
// picked — shown as "Cancelled" so it can't be mistaken for a passed-over bid.
export type BidStatus = "active" | "retracted" | "won" | "lost";

export const BID_STATUS_LABEL: Record<BidStatus, string> = {
  won: "Won",
  lost: "Lost",
  active: "Active",
  retracted: "Cancelled",
};

export const BID_STATUS_CLASS: Record<BidStatus, string> = {
  won: "text-emerald-400",
  lost: "text-neutral-500",
  active: "text-amber-400",
  retracted: "text-amber-500/80 italic",
};

export const BID_STATUS_TITLE: Partial<Record<BidStatus, string>> = {
  retracted: "The bidder cancelled this bid, so it wasn't considered for the win.",
};
