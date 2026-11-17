import { formatEther, parseEther } from "ethers";

export const shortAddress = (value) =>
  value ? `${value.slice(0, 6)}…${value.slice(-4)}` : "";
export const eth = (value) => formatEther(value ?? 0n);
// Only visual percentages use Number, after bigint arithmetic. ETH always stays bigint/string.
export const percent = (part, total) =>
  total > 0n ? Number((part * 10000n) / total) / 100 : 0;
// Rounded share of a milestone with the given integer percentage. The last milestone
// is paid from the remaining escrow on-chain, so the floor never strands any wei.
export const stageBudget = (total, pct) => (total * BigInt(pct)) / 100n;

// The exact amount each milestone will release for a configured percentage split.
// Every stage except the last takes its rounded share; the last stage receives the
// remainder, matching the contract's escrow-clearing payout rule.
export const stageAmounts = (total, pcts) => {
  const amounts = [];
  let paid = 0n;
  for (let index = 0; index < pcts.length; index++) {
    const amount =
      index === pcts.length - 1
        ? total - paid
        : stageBudget(total, pcts[index]);
    amounts.push(amount);
    paid += amount;
  }
  return amounts;
};

export function deadlineView(deadline, open, now) {
  const secondsLeft = Math.max(0, Number(deadline) - now);
  if (!open) return { secondsLeft, state: "closed" };
  return { secondsLeft, state: secondsLeft === 0 ? "confirming" : "open" };
}

export function remainingText(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${Math.floor(seconds)}s`;
}

export function expiryRefundState(contribution, refunded, quote, windowClosed) {
  if (contribution <= 0n || refunded) return null;
  if (quote !== null && quote > 0n) return "claimable";
  if (!windowClosed) return null;
  return quote === null ? "unavailable" : "rounds-to-zero";
}

export function positiveEth(value) {
  if (!/^\d+(\.\d{1,18})?$/.test(value))
    throw new Error(
      "Enter a positive ETH amount with at most 18 decimal places.",
    );
  const wei = parseEther(value);
  if (wei <= 0n) throw new Error("Amount must be greater than zero.");
  return wei;
}
export function safeUrl(value) {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

// Project list filters. Kept here (not in App) so the predicates stay testable.
export function matchesFilter(key, project, account) {
  switch (key) {
    case "mine":
      return !!account && project.creator.toLowerCase() === account.toLowerCase();
    case "backed":
      return (project.contribution ?? 0n) > 0n;
    case "review":
      return (
        Number(project.status) === 1 &&
        !!project.submitted &&
        !project.approved &&
        project.reviewOpen !== false &&
        (project.contribution ?? 0n) > 0n &&
        !project.approvedNow
      );
    default:
      return true;
  }
}
export function errorMessage(error) {
  const code = error?.code ?? error?.info?.error?.code;
  if (
    code === "ACTION_REJECTED" ||
    code === 4001 ||
    error?.info?.error?.code === 4001
  )
    return "Request rejected in MetaMask. You can try again.";
  if (code === "INSUFFICIENT_FUNDS")
    return "Insufficient Sepolia ETH for the amount and gas.";
  if (code === 4902 || error?.info?.error?.code === 4902)
    return "Enable Sepolia in MetaMask: Settings → Advanced → Show test networks, then select Sepolia.";
  if (code === "NETWORK_ERROR" || code === "SERVER_ERROR" || code === "TIMEOUT")
    return "Network request failed. Check MetaMask, Sepolia, and your RPC connection, then refresh.";
  return (
    error?.reason ??
    error?.shortMessage ??
    error?.info?.error?.message ??
    error?.message ??
    "Request failed. Please try again."
  );
}
