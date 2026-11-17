import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrowserProvider, ZeroAddress, getAddress } from "ethers";
import {
  CONFIGURED,
  CONFIG_ERROR,
  CONTRACT_ADDRESS,
  EXPLORER,
  RPC_URL,
  SEPOLIA_CHAIN_ID,
  browserProvider,
  checkedContract,
  injectedWallet,
  readExpiredRefundAmount,
  readMilestoneWindow,
  readProvider,
  refundAmountFromReceipt,
  switchToSepolia,
} from "./contract.js";
import {
  deadlineView,
  errorMessage,
  eth,
  expiryRefundState,
  matchesFilter,
  percent,
  positiveEth,
  remainingText,
  shortAddress,
  stageAmounts,
} from "./utils.js";
import EvidenceForm from "./EvidenceForm.jsx";
import EvidenceView from "./EvidenceView.jsx";

const STATUS = ["Funding", "Successful", "Failed", "Completed", "Expired"];
const TONE = ["funding", "successful", "failed", "completed", "expired"];
const PAGE_SIZE = 6;

const FILTERS = [
  { key: "all", label: "All projects" },
  { key: "mine", label: "Created by me" },
  { key: "backed", label: "I backed" },
  { key: "review", label: "Needs my approval" },
];

function Badge({ status, expired }) {
  return (
    <span className={`badge badge-${expired ? "pending" : TONE[status]}`}>
      <i />
      {expired ? "Awaiting finalization" : STATUS[status]}
    </span>
  );
}

function fundingDeadlineView(project, blockTimestamp, now) {
  if (project.status !== 0n) return null;
  return deadlineView(
    project.deadline,
    BigInt(blockTimestamp) < project.deadline,
    now,
  );
}

// Stage position is already on chain, so the card can show progress for free.
function stageText(project) {
  const stage = Number(project.currentMilestone);
  if (Number(project.status) === 1) return `Milestone ${stage + 1}`;
  if (Number(project.status) === 3) return "All milestones released";
  if (Number(project.status) === 2) return "Funding failed · refunds open";
  if (Number(project.status) === 4) return "Milestone expired · refunds open";
  return `Target ${eth(project.target)} ETH`;
}

function Progress({ value, label, tone }) {
  return (
    <div
      className={`progress${tone ? ` tone-${tone}` : ""}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.min(100, value)}
    >
      <span style={{ width: `${Math.min(100, value)}%` }} />
    </div>
  );
}

function Eth({ value }) {
  return (
    <span className="amount">
      {eth(value)} <small>ETH</small>
    </span>
  );
}

function Skeleton() {
  return (
    <div className="project-grid" aria-hidden="true">
      {[0, 1, 2, 3].map((i) => (
        <div className="skeleton-card" key={i} />
      ))}
    </div>
  );
}

// The right rail is never blank, so the layout does not jump on first click.
function DetailPlaceholder({ onPick }) {
  return (
    <section className="detail-panel detail-placeholder" aria-label="Project details">
      <p className="eyebrow">Project detail</p>
      <h2>Pick a project to see its milestones</h2>
      <p className="muted">
        Each project is split into one or more milestones chosen by its creator.
        Evidence is submitted first, then backers approve with the weight they
        contributed, and only then can the creator release that stage.
      </p>
      <ul className="placeholder-list">
        <li>
          <strong>1–10</strong> milestones, each with a release percentage that
          totals 100%
        </li>
        <li>
          <strong>Custom split</strong> released stage by stage as backers approve
        </li>
        <li>
          <strong>&gt; 50%</strong> of contributed weight is required, exactly 50%
          does not pass
        </li>
      </ul>
      <button className="ghost" onClick={onPick}>
        Browse projects <span>↓</span>
      </button>
    </section>
  );
}

function ContractInfo() {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(CONTRACT_ADDRESS);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }
  if (!CONFIGURED) return null;
  return (
    <div className="contract-info" role="group" aria-label="Sepolia contract">
      <div className="contract-identity">
        <span className="contract-label">Sepolia contract</span>
        <code className="contract-address">{CONTRACT_ADDRESS}</code>
      </div>
      <div className="contract-actions">
        <button type="button" className="ghost tiny" onClick={copy}>
          {copied ? "Copied ✓" : "Copy address"}
        </button>
        <a
          href={`${EXPLORER}/address/${CONTRACT_ADDRESS}`}
          target="_blank"
          rel="noreferrer"
        >
          Etherscan ↗
        </a>
      </div>
    </div>
  );
}

function CreateProject({ ready, busy, transact, onCreated }) {
  const [rows, setRows] = useState([
    { goal: "", pct: "40" },
    { goal: "", pct: "60" },
  ]);
  const [error, setError] = useState("");

  const pctTotal = rows.reduce(
    (sum, row) => sum + (parseInt(row.pct, 10) || 0),
    0,
  );
  const canAdd = rows.length < 10;
  const canRemove = rows.length > 1;

  function updateRow(index, field, value) {
    setRows((current) =>
      current.map((row, i) => (i === index ? { ...row, [field]: value } : row)),
    );
  }
  function addRow() {
    if (canAdd) setRows((current) => [...current, { goal: "", pct: "" }]);
  }
  function removeRow(index) {
    if (canRemove)
      setRows((current) => current.filter((_, i) => i !== index));
  }

  async function submit(event) {
    event.preventDefault();
    setError("");
    try {
      const data = Object.fromEntries(new FormData(event.currentTarget));
      const target = positiveEth(data.target);
      const deadline = Math.floor(new Date(data.deadline).getTime() / 1000);
      if (!Number.isFinite(deadline) || deadline <= Date.now() / 1000)
        throw new Error("Choose a deadline in the future.");
      for (const [key, max] of [["name", 120], ["description", 4000]]) {
        data[key] = data[key].trim();
        if (!data[key] || new TextEncoder().encode(data[key]).length > max)
          throw new Error(`${key}: enter 1–${max} UTF-8 bytes.`);
      }
      const goals = [];
      const pcts = [];
      for (const [i, row] of rows.entries()) {
        const goal = row.goal.trim();
        const pct = parseInt(row.pct, 10);
        if (!goal || new TextEncoder().encode(goal).length > 2000)
          throw new Error(`Milestone ${i + 1}: enter a goal of 1–2000 UTF-8 bytes.`);
        if (!Number.isInteger(pct) || pct < 1 || pct > 100)
          throw new Error(`Milestone ${i + 1}: enter a percentage from 1 to 100.`);
        goals.push(goal);
        pcts.push(pct);
      }
      if (pcts.reduce((a, b) => a + b, 0) !== 100)
        throw new Error("Milestone percentages must add up to 100.");
      if (
        await transact("Create project", (c) =>
          c.createProject(
            data.name,
            data.description,
            target,
            deadline,
            goals,
            pcts,
          ),
        )
      )
        onCreated();
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  return (
    <section className="panel create-panel">
      <div className="section-heading">
        <div>
          <p className="eyebrow">New campaign</p>
          <h2>Create a project</h2>
        </div>
      </div>
      <p className="muted">
        Set the funding target, the deadline, and the milestones backers will
        approve. Each milestone releases its percentage of the raised funds.
      </p>
      <form onSubmit={submit}>
        <fieldset disabled={!ready || busy}>
          <label>
            Project name
            <input
              name="name"
              required
              maxLength={120}
              placeholder="e.g. Campus NFT ticketing"
            />
          </label>
          <label>
            Project description
            <textarea
              name="description"
              required
              maxLength={4000}
              rows={3}
              placeholder="What are you building, and why should backers fund it?"
            />
          </label>
          <div className="form-grid">
            <label>
              Funding goal · ETH
              <input name="target" inputMode="decimal" required placeholder="0.01" />
            </label>
            <label>
              Funding deadline · your local time
              <input name="deadline" type="datetime-local" required />
            </label>
          </div>

          <div className="milestone-editor">
            {rows.map((row, index) => (
              <div className="milestone-row" key={index}>
                <div className="milestone-row-head">
                  <span className="milestone-number">0{index + 1}</span>
                  <label className="milestone-pct">
                    Release
                    <span>
                      <input
                        value={row.pct}
                        onChange={(e) => updateRow(index, "pct", e.target.value)}
                        inputMode="numeric"
                        required
                        aria-label={`Milestone ${index + 1} percentage`}
                      />
                      %
                    </span>
                  </label>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Remove milestone ${index + 1}`}
                    onClick={() => removeRow(index)}
                    disabled={!canRemove}
                  >
                    ×
                  </button>
                </div>
                <label className="milestone-goal">
                  Goal
                  <textarea
                    value={row.goal}
                    onChange={(e) => updateRow(index, "goal", e.target.value)}
                    maxLength={2000}
                    rows={2}
                    required
                    placeholder="Deliverable backers will review"
                  />
                </label>
              </div>
            ))}
          </div>
          <div className="milestone-editor-actions">
            <button type="button" className="ghost" onClick={addRow} disabled={!canAdd}>
              Add milestone
            </button>
            <span className={`pct-total ${pctTotal === 100 ? "ok" : "bad"}`}>
              Total {pctTotal}%{pctTotal === 100 ? " · ready" : " · must equal 100"}
            </span>
          </div>

          <p className="form-note">
            Target, deadline and the milestone split are permanent after
            creation. Gas is paid separately, and backers must approve each
            milestone before funds are released.
          </p>
          <button className="primary" type="submit">
            Create on Sepolia <span>↗</span>
          </button>
        </fieldset>
        {!ready && (
          <p className="muted" style={{ marginTop: 12 }}>
            Configure the contract and connect MetaMask on Sepolia to create a
            project.
          </p>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}

function ProjectDetails({ data, account, ready, busy, now, transact, onClose }) {
  const {
    project: p,
    milestones,
    contribution,
    refunded,
    approvals,
    milestoneWindow,
    expiredRefundAmount,
    claimablePayout,
    blockTimestamp,
    id,
  } = data;
  const [error, setError] = useState("");
  const isCreator =
    account && account.toLowerCase() === p.creator.toLowerCase();
  const fundingWindow = fundingDeadlineView(p, blockTimestamp, now);
  const expired = fundingWindow?.state === "closed";
  const remainingTarget = p.target - p.totalRaised;

  async function contribute(event) {
    event.preventDefault();
    setError("");
    try {
      const amount = positiveEth(
        new FormData(event.currentTarget).get("amount"),
      );
      const form = event.currentTarget;
      if (
        await transact("Contribute", (c) => c.contribute(id, { value: amount }))
      )
        form.reset();
    } catch (e) {
      setError(errorMessage(e));
    }
  }
  async function submitEvidenceTx(index, digest, text) {
    setError("");
    await transact(`Submit milestone ${index + 1}`, (c) =>
      c.submitEvidence(id, index, text, digest),
    );
  }
  async function withdrawPayout(event) {
    event.preventDefault();
    setError("");
    try {
      const enteredAddress = new FormData(event.currentTarget).get("recipient").trim();
      const recipient = getAddress(enteredAddress || account);
      if (recipient === ZeroAddress) throw new Error("Enter a nonzero payout recipient address.");
      await transact("Withdraw released payout", (c) => c.claimPayout(id, recipient));
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <section className="detail-panel" aria-label="Project details">
      <div className="detail-head">
        <p className="eyebrow">Project #{id.toString().padStart(3, "0")}</p>
        <div className="detail-head-actions">
          <Badge status={Number(p.status)} expired={expired} />
          <button
            className="icon-button"
            aria-label="Close project details"
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </div>
      <h2>{p.name}</h2>
      <p className="description">{p.description}</p>
      <p className="creator-line">
        Created by{" "}
        <a
          href={`${EXPLORER}/address/${p.creator}`}
          target="_blank"
          rel="noreferrer"
        >
          {shortAddress(p.creator)}
        </a>
        {isCreator && " · this is you"}
      </p>

      <div className="funding-number">
        <Eth value={p.totalRaised} />
        <span className="muted">of {eth(p.target)} ETH goal</span>
      </div>
      <Progress
        value={percent(p.totalRaised, p.target)}
        label="Funding progress"
        tone={p.status === 2n ? "muted" : p.status === 0n ? undefined : "success"}
      />

      <div className="detail-stats">
        <div className="stat">
          <span>Deadline</span>
          <strong>{new Date(Number(p.deadline) * 1000).toLocaleString()}</strong>
        </div>
        <div className="stat">
          <span>Held in escrow</span>
          <strong>
            <Eth value={p.escrowBalance} />
          </strong>
        </div>
        <div className="stat">
          <span>Your contribution</span>
          <strong>
            <Eth value={contribution} />
          </strong>
        </div>
        <div className="stat">
          <span>Funding goal</span>
          <strong>
            <Eth value={p.target} />
          </strong>
        </div>
      </div>

      {claimablePayout > 0n && (
        <section aria-label="Creator payout">
          <div className="stat highlight">
            <span>Creator payout available</span>
            <strong><Eth value={claimablePayout} /></strong>
          </div>
          {isCreator && (
            <form className="payout-form" onSubmit={withdrawPayout}>
              <label>
                Recipient address · defaults to your wallet
                <input
                  name="recipient"
                  placeholder={account}
                  spellCheck={false}
                  autoComplete="off"
                  disabled={!ready || busy}
                />
              </label>
              <button className="primary" disabled={!ready || busy}>
                Withdraw payout
              </button>
            </form>
          )}
        </section>
      )}

      {refunded && (
        <p className="success-note">
          ✓ Your refund has been paid.
        </p>
      )}

      {fundingWindow?.state === "confirming" && (
        <p className="form-note">Waiting for a block to confirm the funding deadline.</p>
      )}

      {p.status === 0n &&
        !expired &&
        (isCreator ? (
          <p className="notice inline">
            <strong>You are the creator of this project</strong>
            <p>Creators cannot fund their own campaign.</p>
          </p>
        ) : (
          <form className="contribute-form" onSubmit={contribute}>
            <div className="contribute-heading">
              <label htmlFor="contribution-amount">Contribution amount</label>
              <span className="contribute-remaining">
                {eth(remainingTarget)} ETH remaining
              </span>
            </div>
            <div className="contribute-entry">
              <div className="contribute-amount">
                <input
                  id="contribution-amount"
                  name="amount"
                  aria-label="Contribution amount in ETH"
                  aria-describedby="contribution-limit"
                  inputMode="decimal"
                  placeholder={eth(remainingTarget)}
                  required
                  disabled={!ready || busy}
                />
                <span aria-hidden="true">ETH</span>
              </div>
              <button type="submit" className="primary" disabled={!ready || busy}>
                Contribute <span aria-hidden="true">↗</span>
              </button>
            </div>
            <p id="contribution-limit" className="form-note">
              Any excess is returned in the same transaction.
            </p>
          </form>
        ))}

      {expired && (
        <div className="notice network-notice">
          <div>
            <strong>Deadline passed without reaching the goal</strong>
            <p>Finalize funding to enable full refunds for every backer.</p>
          </div>
          <button
            disabled={!ready || busy}
            onClick={() =>
              transact("Finalize funding", (c) => c.finalizeFunding(id))
            }
          >
            Finalize funding
          </button>
        </div>
      )}

      {p.status === 2n && contribution > 0n && !refunded && (
        <>
          <p className="form-note">Funding failed. You can reclaim your full contribution.</p>
          <button
            className="primary"
            disabled={!ready || busy}
            onClick={() => transact("Claim refund", (c) => c.claimRefund(id))}
          >
            Claim refund · {eth(contribution)} ETH
          </button>
        </>
      )}

      {p.status === 3n && (
        <p className="success-note">
          ✓ All milestones are complete. All funds have been released from escrow.
        </p>
      )}

      <div className="section-heading milestone-heading">
        <h3>The milestones</h3>
        <span>Evidence → Approval → Release</span>
      </div>

      {(() => {
        const releaseAmounts = stageAmounts(
          p.totalRaised,
          milestones.map((m) => Number(m.pct)),
        );
        return milestones.map((m, index) => {
        const isCurrentStage = BigInt(index) === p.currentMilestone;
        const current = p.status === 1n && isCurrentStage;
        const projected = p.status === 0n;
        const stageAmount = releaseAmounts[index] ?? 0n;
        const displayAmount = m.withdrawn ? m.withdrawnAmount : stageAmount;
        const deadline =
          isCurrentStage && milestoneWindow?.deadline > 0n
            ? deadlineView(milestoneWindow.deadline, milestoneWindow.open, now)
            : null;
        const windowClosed = deadline?.state === "closed";
        const refundState = isCurrentStage
          ? expiryRefundState(contribution, refunded, expiredRefundAmount, windowClosed)
          : null;
        const stateLabel = m.withdrawn
          ? "Released"
          : m.approved
            ? "Approved"
            : windowClosed
              ? "Timed out"
              : m.submitted
                ? "In review"
                : current
                  ? "Awaiting evidence"
                  : "Pending";
        const stateClass = m.withdrawn
          ? "is-released"
          : m.approved
            ? "is-approved"
            : m.submitted && !windowClosed
              ? "is-review"
              : "";
        return (
          <article
            className={`milestone ${m.withdrawn ? "done" : ""} ${current ? "current" : ""}`}
            key={index}
          >
            <div className="milestone-top">
              <span className="milestone-number">0{index + 1}</span>
              <div>
                <h4>
                  Milestone {index + 1}
                  <span className="share">{Number(m.pct)}%</span>
                </h4>
                <p>{m.goal}</p>
              </div>
              <span className={`milestone-state ${stateClass}`}>
                {stateLabel}
              </span>
            </div>

            <div className="stage-meta">
              <span>
                {projected ? "Projected" : "Stage budget"}:{" "}
                <b>
                  {projected && p.totalRaised === 0n
                    ? "—"
                    : `${eth(displayAmount)} ETH`}
                </b>
                {projected && p.totalRaised > 0n && (
                  <> of {eth(p.totalRaised)} ETH raised</>
                )}
              </span>
              {m.withdrawn && (
                <span>
                  Released from escrow: <b>{eth(m.withdrawnAmount)} ETH</b>
                </span>
              )}
            </div>

            {m.submitted && (
              <EvidenceView evidence={m.evidence} digest={m.evidenceCid} />
            )}

            <div className="approval-caption">
              <span>
                Approval weight · {eth(m.approvalWeight)} /{" "}
                {eth(p.totalRaised)} ETH
              </span>
              <strong>{percent(m.approvalWeight, p.totalRaised)}%</strong>
            </div>
            <Progress
              value={percent(m.approvalWeight, p.totalRaised)}
              label={`Milestone ${index + 1} approval`}
              tone={m.approved ? "success" : undefined}
            />
            <p className="form-note tight">
              Needs more than 50% of contributed weight. Exactly 50% fails.
            </p>

            {deadline?.state === "open" && (
              <p className="form-note tight">
                {m.submitted
                  ? `Approval closes in ${remainingText(deadline.secondsLeft)}.`
                  : `Creator has ${remainingText(deadline.secondsLeft)} to submit evidence.`}
              </p>
            )}
            {deadline?.state === "confirming" && (
              <p className="form-note tight">Waiting for a block to confirm the milestone deadline.</p>
            )}
            {windowClosed && (
              <p className="form-note tight">
                {m.submitted ? "Approval deadline passed." : "Evidence submission deadline passed."}
              </p>
            )}
            {current && !m.approved && milestoneWindow === null && (
              <p className="form-note tight">
                This deployment does not provide milestone timing. Check the configured contract address.
              </p>
            )}

            <div className="milestone-actions">
              {current && milestoneWindow?.open && !m.submitted && isCreator && (
                <div style={{ width: "100%" }}>
                  <EvidenceForm
                    index={index}
                    ready={ready}
                    busy={busy}
                    onSubmit={submitEvidenceTx}
                  />
                </div>
              )}
              {current && milestoneWindow?.open && m.submitted && !m.approved && contribution > 0n && (
                <button
                  className="primary"
                  disabled={!ready || busy || approvals[index]}
                  onClick={() =>
                    transact(`Approve milestone ${index + 1}`, (c) =>
                      c.approveMilestone(id, index),
                    )
                  }
                >
                  {approvals[index]
                    ? "You have approved this milestone"
                    : `Approve · ${eth(contribution)} ETH weight`}
                </button>
              )}
              {current && m.approved && !m.withdrawn && (
                isCreator ? (
                  <>
                    {stageAmount > 0n && (
                      <button
                        className="primary"
                        disabled={!ready || busy}
                        onClick={() =>
                          transact(`Release and withdraw milestone ${index + 1}`, (c) =>
                            c.withdrawMilestone(id, index),
                          )
                        }
                      >
                        Release &amp; withdraw · {eth(stageAmount)} ETH
                      </button>
                    )}
                    <button
                      className={stageAmount > 0n ? "ghost" : "primary"}
                      disabled={!ready || busy}
                      onClick={() =>
                        transact(`Release milestone ${index + 1}`, (c) =>
                          c.releaseMilestone(id, index),
                        )
                      }
                    >
                      {stageAmount === 0n ? "Release milestone · 0 ETH" : "Release to creator balance"}
                    </button>
                    <p className="form-note tight">
                      Release advances the project and credits any payout to your balance.
                    </p>
                  </>
                ) : (
                  <p className="form-note tight">
                    Waiting for the creator to release this milestone.
                  </p>
                )
              )}
              {refundState === "unavailable" && (
                <p className="form-note">
                  This deployment does not provide a refund quote.
                </p>
              )}
              {refundState === "rounds-to-zero" && (
                <p className="form-note">Your share of the remaining escrow rounds down to 0 wei.</p>
              )}
              {refundState === "claimable" && (
                <>
                  <p className="form-note">You can reclaim your share of the remaining escrow.</p>
                  <button
                    className="primary"
                    disabled={!ready || busy}
                    onClick={() =>
                      transact("Claim expired refund", (c) =>
                        c.claimExpiredRefund(id),
                      )
                    }
                  >
                    Claim refund · {eth(expiredRefundAmount)} ETH
                  </button>
                </>
              )}
            </div>
          </article>
        );
        });
      })}

      {!ready && (
        <p className="form-note">Connect MetaMask on Sepolia to take part.</p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <p className="risk-note">
        Prototype limits: contributions are capped at the target and any excess
        is returned in the same transaction. If evidence is not submitted or
        approved before its deadline, backers can reclaim their share of the
        remaining escrow.
      </p>
    </section>
  );
}

export default function App() {
  const [account, setAccount] = useState(""),
    [chain, setChain] = useState(null);
  const [tab, setTab] = useState("explore"),
    [projects, setProjects] = useState([]),
    [count, setCount] = useState(0n);
  const [page, setPage] = useState(0),
    [selected, setSelected] = useState(null),
    [detail, setDetail] = useState(null);
  const [filter, setFilter] = useState("all"),
    [lastUpdated, setLastUpdated] = useState(null);
  const [loading, setLoading] = useState(false),
    [loadError, setLoadError] = useState("");
  const [walletError, setWalletError] = useState(""),
    [walletBusy, setWalletBusy] = useState(false);
  const [tx, setTx] = useState(null),
    [history, setHistory] = useState([]);
  const [blockClock, setBlockClock] = useState(null);
  const [tick, setTick] = useState(() => performance.now());
  const now = blockClock
    ? blockClock.timestamp + Math.max(0, Math.floor((tick - blockClock.observedAt) / 1000))
    : null;
  const requestId = useRef(0),
    txLock = useRef(false),
    walletEpoch = useRef(0),
    refreshRef = useRef(null),
    detailRef = useRef(null);
  const ready = CONFIGURED && !!account && chain === SEPOLIA_CHAIN_ID;
  const busy = tx?.status === "wallet" || tx?.status === "pending";
  const activeDetail =
    detail?.account === account && detail.id === selected ? detail : null;
  const selectedFundingWindow = activeDetail
    ? fundingDeadlineView(activeDetail.project, activeDetail.blockTimestamp, now)
    : null;
  const selectedMilestoneWindow = activeDetail?.milestoneWindow;
  const waitingForDeadlineBlock =
    selectedFundingWindow?.state === "confirming" ||
    (selectedMilestoneWindow?.open && now >= Number(selectedMilestoneWindow.deadline));

  // Read-only requests never request a signer or wallet authorization.
  const refresh = useCallback(async () => {
    const request = ++requestId.current;
    if (!CONFIGURED) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError("");
    let provider;
    try {
      provider = readProvider();
      const contract = await checkedContract(provider);
      // One block snapshot keeps project totals, approvals and escrow consistent.
      const block = await provider.getBlock("latest");
      if (!block) throw new Error("Could not read the latest Sepolia block. Refresh to try again.");
      const nextClock = { timestamp: block.timestamp, observedAt: performance.now() };
      const snapshot = { blockTag: block.number };
      const total = await contract.projectCount(snapshot);
      const start = total - 1n - BigInt(page * PAGE_SIZE);
      const ids = Array.from(
        { length: PAGE_SIZE },
        (_, i) => start - BigInt(i),
      ).filter((id) => id >= 0n);
      const [rows, details] = await Promise.all([
        Promise.all(
          ids.map(async (id) => {
            const project = await contract.getProject(id, snapshot);
            const row = { id, ...project.toObject() };
            if (!account) return row;
            // Extra per-row data powers the "I backed" / "needs my approval"
            // filters. Reads only, so no wallet prompt.
            const stage = Number(project.currentMilestone);
            const [contribution, approvedNow] = await Promise.all([
              contract.contributions(id, account, snapshot),
              contract.hasApproved(id, stage, account, snapshot),
            ]);
            const extra = {
              contribution,
              approvedNow,
              submitted: false,
              approved: false,
            };
            if (project.status === 1n && contribution > 0n && !approvedNow) {
              const [milestone, window] = await Promise.all([
                contract.getMilestone(id, stage, snapshot),
                readMilestoneWindow(contract, id, snapshot),
              ]);
              extra.submitted = milestone.submitted;
              extra.approved = milestone.approved;
              extra.reviewOpen = window?.open === true;
            }
            return { ...row, ...extra };
          }),
        ),
        selected === null
          ? null
          : (async () => {
              const [
                project,
                contribution,
                refunded,
                milestoneWindow,
                expiredRefundAmount,
                claimablePayout,
                milestoneCount,
              ] = await Promise.all([
                contract.getProject(selected, snapshot),
                account
                  ? contract.contributions(selected, account, snapshot)
                  : 0n,
                account
                  ? contract.refunded(selected, account, snapshot)
                  : false,
                readMilestoneWindow(contract, selected, snapshot),
                account
                  ? readExpiredRefundAmount(contract, selected, account, snapshot)
                  : 0n,
                contract.claimablePayouts(selected, snapshot),
                contract.getMilestoneCount(selected, snapshot),
              ]);
              const stageCount = Number(milestoneCount);
              const indices = Array.from({ length: stageCount }, (_, i) => i);
              const [milestoneRows, approvals] = await Promise.all([
                Promise.all(indices.map((i) =>
                  contract.getMilestone(selected, i, snapshot))),
                Promise.all(
                  account
                    ? indices.map((i) =>
                      contract.hasApproved(selected, i, account, snapshot))
                    : indices.map(() => false),
                ),
              ]);
              return {
                id: selected,
                account,
                blockTimestamp: block.timestamp,
                project: project.toObject(),
                milestones: milestoneRows.map((m) => m.toObject()),
                contribution,
                refunded,
                approvals,
                milestoneWindow,
                expiredRefundAmount,
                claimablePayout,
              };
            })(),
      ]);
      if (request !== requestId.current) return;
      setCount(total);
      setProjects(rows);
      setDetail(details);
      // Seeing the same block again should not restart its countdown.
      setBlockClock((previous) =>
        previous?.timestamp === nextClock.timestamp ? previous : nextClock,
      );
      setLastUpdated(new Date());
    } catch (e) {
      if (request === requestId.current) {
        setLoadError(errorMessage(e));
        setProjects([]);
        setDetail(null);
      }
    } finally {
      provider?.destroy();
      if (request === requestId.current) setLoading(false);
    }
  }, [account, chain, page, selected]);
  refreshRef.current = refresh;

  useEffect(() => {
    setDetail(null);
    refresh();
    const poll = setInterval(refresh, 15000);
    return () => {
      clearInterval(poll);
      requestId.current++;
    };
  }, [refresh]);
  useEffect(() => {
    if (!waitingForDeadlineBlock || loading) return;
    const timer = setTimeout(refresh, 3000);
    return () => clearTimeout(timer);
  }, [loading, refresh, waitingForDeadlineBlock]);
  useEffect(() => {
    const timer = setInterval(() => setTick(performance.now()), 1000),
      wallet = injectedWallet();
    if (!wallet) return () => clearInterval(timer);
    let live = true;
    const accountsChanged = (accounts) => {
      walletEpoch.current++;
      if (live) {
        setDetail(null);
        setAccount(accounts[0] ? getAddress(accounts[0]) : "");
      }
    };
    const chainChanged = (chainId) => {
      walletEpoch.current++;
      if (live) setChain(BigInt(chainId));
    };
    const disconnected = () => {
      walletEpoch.current++;
      if (live) {
        setAccount("");
        setChain(null);
      }
    };
    wallet.on("accountsChanged", accountsChanged);
    wallet.on("chainChanged", chainChanged);
    wallet.on("disconnect", disconnected);
    const initialEpoch = walletEpoch.current;
    Promise.all([
      wallet.request({ method: "eth_accounts" }),
      wallet.request({ method: "eth_chainId" }),
    ])
      .then(([accounts, chainId]) => {
        if (live && walletEpoch.current === initialEpoch) {
          setAccount(accounts[0] ? getAddress(accounts[0]) : "");
          setChain(BigInt(chainId));
        }
      })
      .catch((e) => {
        if (live) setWalletError(errorMessage(e));
      });
    return () => {
      live = false;
      clearInterval(timer);
      wallet.removeListener("accountsChanged", accountsChanged);
      wallet.removeListener("chainChanged", chainChanged);
      wallet.removeListener("disconnect", disconnected);
    };
  }, []);

  // On stacked layouts the detail sits below the grid, so bring it into view.
  // On wide screens it is a sticky rail and must not steal the scroll position.
  useEffect(() => {
    if (!activeDetail || !detailRef.current) return;
    if (!window.matchMedia("(max-width: 1120px)").matches) return;
    detailRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [activeDetail?.id]);

  // Clear finished transaction banners automatically; errors linger a bit longer.
  useEffect(() => {
    if (!tx || tx.status === "wallet" || tx.status === "pending") return;
    const timeout = setTimeout(
      () => setTx(null),
      tx.status === "error" ? 12000 : 7000,
    );
    return () => clearTimeout(timeout);
  }, [tx]);

  async function connect() {
    setWalletBusy(true);
    setWalletError("");
    let provider;
    try {
      provider = browserProvider();
      const accounts = await provider.send("eth_requestAccounts", []);
      setAccount(accounts[0] ? getAddress(accounts[0]) : "");
      setChain((await provider.getNetwork()).chainId);
    } catch (e) {
      setWalletError(errorMessage(e));
    } finally {
      provider?.destroy();
      setWalletBusy(false);
    }
  }
  async function switchNetwork() {
    setWalletBusy(true);
    setWalletError("");
    try {
      await switchToSepolia();
      setChain(
        BigInt(await injectedWallet().request({ method: "eth_chainId" })),
      );
    } catch (e) {
      setWalletError(errorMessage(e));
    } finally {
      setWalletBusy(false);
    }
  }
  // Acquire a fresh signer for every operation to avoid using a previous account.
  async function transact(label, send) {
    if (txLock.current) return null;
    txLock.current = true;
    setTx({ status: "wallet", label });
    let provider, hash;
    try {
      if (!ready)
        throw new Error(
          "Configure the contract and connect MetaMask on Sepolia.",
        );
      const epoch = walletEpoch.current;
      provider = new BrowserProvider(injectedWallet());
      provider.pollingInterval = 1000;
      const contract = await checkedContract(provider),
        signer = await provider.getSigner(account);
      if (
        walletEpoch.current !== epoch ||
        (await signer.getAddress()).toLowerCase() !== account.toLowerCase()
      )
        throw new Error("Wallet changed. Review the account and try again.");
      const response = await send(contract.connect(signer));
      hash = response.hash;
      setTx({ status: "pending", label, hash });
      let receipt;
      try {
        receipt = await response.wait(1);
      } catch (e) {
        if (e.code !== "TRANSACTION_REPLACED") throw e;
        hash = e.replacement?.hash ?? hash;
        if (e.cancelled)
          throw new Error(
            "Transaction cancelled or replaced in MetaMask. Check Etherscan before retrying.",
          );
        receipt = e.receipt;
      }
      if (!receipt || receipt.status !== 1)
        throw new Error("Transaction reverted. Check Etherscan.");
      const refundWei = refundAmountFromReceipt(contract, receipt);
      const result = {
        status: "success",
        label: refundWei === null ? label : `Refund paid · ${eth(refundWei)} ETH`,
        hash: receipt.hash,
      };
      setTx(result);
      setHistory((items) => [result, ...items].slice(0, 12));
      await refreshRef.current();
      return receipt;
    } catch (e) {
      setTx({ status: "error", label, hash, message: errorMessage(e) });
      return null;
    } finally {
      provider?.destroy();
      txLock.current = false;
    }
  }

  const visible = useMemo(
    () => projects.filter((p) => matchesFilter(filter, p, account)),
    [projects, filter, account],
  );
  const filterCounts = useMemo(
    () =>
      Object.fromEntries(
        FILTERS.map((f) => [
          f.key,
          projects.filter((p) => matchesFilter(f.key, p, account)).length,
        ]),
      ),
    [projects, account],
  );
  const networkState =
    chain === null ? "idle" : chain === SEPOLIA_CHAIN_ID ? "ok" : "wrong";

  return (
    <div className="shell">
      <header className="site-header">
        <div className="header-inner">
          <button className="brand" onClick={() => setTab("explore")}>
            <span className="brand-mark">M</span>
            MilestoneFund
          </button>
          <nav aria-label="Main navigation">
            <button
              className={tab === "explore" ? "active" : ""}
              onClick={() => setTab("explore")}
            >
              Explore
            </button>
            <button
              className={tab === "create" ? "active" : ""}
              onClick={() => setTab("create")}
            >
              Create project
            </button>
          </nav>
          <div className="wallet-controls">
            <span className={`network ${networkState}`}>
              <i />
              {chain === null
                ? "Wallet not connected"
                : chain === SEPOLIA_CHAIN_ID
                  ? "Sepolia testnet"
                  : "Wrong network"}
            </span>
            <button
              className={`wallet-button ${account ? "connected" : ""}`}
              disabled={walletBusy}
              onClick={connect}
            >
              {walletBusy
                ? "Connecting…"
                : account
                  ? shortAddress(account)
                  : "Connect MetaMask"}
              <span>↗</span>
            </button>
          </div>
        </div>
      </header>

      <main>
        {tab === "explore" && (
          <section className="page-intro">
            <div className="hero-grid">
              <div>
                <p className="eyebrow">COMP7610 · Sepolia testnet</p>
                <h1>Fund work across custom milestones.</h1>
                <p className="lede">
                  Backers pool test ETH into escrow. The creator delivers,
                  backers approve with the weight they contributed, and funds
                  unlock stage by stage at the chosen percentages — no platform
                  in the middle.
                </p>
                <ContractInfo />
              </div>
              <div className="flow">
                <div className="flow-step">
                  <span className="flow-num">1</span>
                  <div>
                    <strong>Contribute before the deadline</strong>
                    <span className="body">
                      Every contribution is recorded on-chain with its weight.
                    </span>
                  </div>
                </div>
                <div className="flow-step">
                  <span className="flow-num">2</span>
                  <div>
                    <strong>Creator submits evidence</strong>
                    <span className="body">
                      Deliverables are packed into an IPFS CID and pinned before
                      the digest is recorded on-chain.
                    </span>
                  </div>
                </div>
                <div className="flow-step">
                  <span className="flow-num">3</span>
                  <div>
                    <strong>Backers approve, funds release</strong>
                    <span className="body">
                      More than 50% of weight unlocks each stage at its
                      percentage until the escrow is empty.
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {!CONFIGURED && (
          <aside className="notice config-notice" role="status">
            <div>
              <strong>
                {CONFIG_ERROR
                  ? "Configuration needs attention"
                  : "Sepolia contract not configured"}
              </strong>
              <p>
                {CONFIG_ERROR ||
                  "No contract is configured yet. Deploy contracts/MilestoneFund.sol in Remix, put its address in VITE_CONTRACT_ADDRESS in .env.local, then restart Vite. Real project data will appear here."}
              </p>
            </div>
          </aside>
        )}

        {chain !== null && chain !== SEPOLIA_CHAIN_ID && (
          <aside className="notice network-notice">
            <div>
              <strong>Switch your wallet to Sepolia</strong>
              <p>
                Project transactions require the Ethereum Sepolia test network.
              </p>
            </div>
            <button disabled={walletBusy} onClick={switchNetwork}>
              Switch to Sepolia
            </button>
          </aside>
        )}

        {walletError && (
          <p className="error" role="alert">
            {walletError}
          </p>
        )}

        {tab === "create" ? (
          <CreateProject
            ready={ready}
            busy={busy}
            transact={transact}
            onCreated={() => {
              setPage(0);
              setTab("explore");
            }}
          />
        ) : (
          <section className="projects-section" id="projects">
            <div className="section-heading">
              <div>
                <h2>
                  Explore projects{" "}
                  <span className="count">
                    {CONFIGURED && !loadError ? count.toString() : "—"}
                  </span>
                </h2>
              </div>
              <button
                className="text-button"
                onClick={refresh}
                disabled={loading || !CONFIGURED}
              >
                {loading ? "Loading…" : "Refresh ↻"}
              </button>
            </div>

            {!loadError && projects.length > 0 && (
              <div className="toolbar">
                <div className="filters" role="tablist" aria-label="Filters">
                  {FILTERS.map((f) => (
                    <button
                      key={f.key}
                      role="tab"
                      aria-selected={filter === f.key}
                      className={filter === f.key ? "active" : ""}
                      disabled={f.key !== "all" && !account}
                      onClick={() => setFilter(f.key)}
                    >
                      {f.label}
                      <em>{filterCounts[f.key] ?? 0}</em>
                    </button>
                  ))}
                </div>
                <span className="stamp">
                  {!account
                    ? "Connect MetaMask to filter by your activity"
                    : lastUpdated
                      ? `Updated ${lastUpdated.toLocaleTimeString()} · auto-refresh 15s`
                      : ""}
                </span>
              </div>
            )}

            {loadError ? (
              <div className="notice error" role="alert">
                <strong>Could not load on-chain data</strong>
                <p>{loadError}</p>
                {!RPC_URL && (
                  <p>
                    Without optional VITE_SEPOLIA_RPC_URL, MetaMask must be
                    installed and set to Sepolia for read-only browsing.
                  </p>
                )}
              </div>
            ) : (
              <div className={`workspace${activeDetail ? " with-detail" : ""}`}>
                <div className="list-column">
                  {loading && !projects.length ? (
                    <Skeleton />
                  ) : projects.length === 0 ? (
                    <div className="empty-state">
                      <h3>
                        {CONFIGURED
                          ? "No projects yet."
                          : "Contract not configured."}
                      </h3>
                      <p>
                        {CONFIGURED
                          ? "Nothing has been created on this contract yet. Start the first campaign."
                          : "Connect a deployed contract to explore real projects and their progress."}
                      </p>
                      <button
                        className="primary"
                        onClick={() => setTab("create")}
                      >
                        Create a project <span>↗</span>
                      </button>
                    </div>
                  ) : visible.length === 0 ? (
                    <div className="empty-state">
                      <h3>Nothing matches this filter</h3>
                      <p>
                        Filters apply to the {projects.length} projects loaded on
                        this page. Try another page or switch back to all
                        projects.
                      </p>
                      <button onClick={() => setFilter("all")}>Show all</button>
                    </div>
                  ) : (
                    <div className="project-grid">
                      {visible.map((p) => {
                        const fundingWindow = fundingDeadlineView(p, blockClock.timestamp, now);
                        const expired = fundingWindow?.state === "closed";
                        const showDeadline = fundingWindow && !expired;
                        const deadlineText = fundingWindow?.state === "confirming"
                          ? "Waiting for deadline block"
                          : showDeadline && `${remainingText(fundingWindow.secondsLeft)} left`;
                        return (
                          <button
                            className={`project-card ${selected === p.id ? "selected" : ""}`}
                            key={p.id.toString()}
                            onClick={() => setSelected(p.id)}
                            aria-pressed={selected === p.id}
                          >
                            <div className="card-top">
                              <span className="project-id">
                                PROJECT #{p.id.toString().padStart(3, "0")}
                              </span>
                              <Badge
                                status={Number(p.status)}
                                expired={expired}
                              />
                            </div>
                            <h3>{p.name}</h3>
                            <p className="card-description">{p.description}</p>
                            <div className="card-amount">
                              <Eth value={p.totalRaised} />
                              <span className="pct">
                                {percent(p.totalRaised, p.target)}%
                              </span>
                            </div>
                            <Progress
                              value={percent(p.totalRaised, p.target)}
                              label={`${p.name} funding`}
                              tone={
                                p.status === 2n
                                  ? "muted"
                                  : p.status === 0n
                                    ? undefined
                                    : "success"
                              }
                            />
                            <div className="card-meta">
                              <span
                                className={
                                  showDeadline
                                    ? `deadline${fundingWindow.secondsLeft < 86400 ? " urgent" : ""}`
                                    : "stage"
                                }
                              >
                                {showDeadline ? deadlineText : stageText(p)}
                              </span>
                              <span className="card-goal">
                                of {eth(p.target)} ETH
                              </span>
                            </div>
                            <div className="card-foot">
                              <span
                                className={
                                  p.contribution > 0n ? "chip" : "muted-chip"
                                }
                              >
                                {p.contribution > 0n
                                  ? `You backed ${eth(p.contribution)} ETH`
                                  : "40% / 60% milestones"}
                              </span>
                              <span className="card-cta">View project ↗</span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {count > BigInt(PAGE_SIZE) && (
                    <div className="pagination">
                      <button
                        className="ghost"
                        disabled={page === 0 || loading}
                        onClick={() => setPage((p) => p - 1)}
                      >
                        ← Newer
                      </button>
                      <span>
                        Page {page + 1} of{" "}
                        {Math.max(1, Math.ceil(Number(count) / PAGE_SIZE))}
                      </span>
                      <button
                        className="ghost"
                        disabled={
                          BigInt((page + 1) * PAGE_SIZE) >= count || loading
                        }
                        onClick={() => setPage((p) => p + 1)}
                      >
                        Older →
                      </button>
                    </div>
                  )}
                </div>

                <aside
                  key={activeDetail?.id ?? "placeholder"}
                  className="detail-column"
                  ref={detailRef}
                >
                  {activeDetail ? (
                    <ProjectDetails
                      key={`${activeDetail.id}-${account}`}
                      data={activeDetail}
                      account={account}
                      ready={ready}
                      busy={busy}
                      now={now}
                      transact={transact}
                      onClose={() => setSelected(null)}
                    />
                  ) : (
                    <DetailPlaceholder
                      onPick={() =>
                        document
                          .getElementById("projects")
                          ?.scrollIntoView({ behavior: "smooth", block: "start" })
                      }
                    />
                  )}
                </aside>
              </div>
            )}
          </section>
        )}

        {history.length > 0 && (
          <section className="panel history">
            <h3>Your confirmed transactions · this session</h3>
            {history.map((item) => (
              <a
                key={item.hash}
                href={`${EXPLORER}/tx/${item.hash}`}
                target="_blank"
                rel="noreferrer"
              >
                <span>{item.label}</span>
                <span>{shortAddress(item.hash)} ↗</span>
              </a>
            ))}
          </section>
        )}
      </main>

      <footer>
        <span className="brand">
          <span className="brand-mark">M</span> MilestoneFund
        </span>
        <p>COMP7610 · A course prototype on Sepolia</p>
        {CONFIGURED ? (
          <a
            href={`${EXPLORER}/address/${CONTRACT_ADDRESS}`}
            target="_blank"
            rel="noreferrer"
          >
            Contract {shortAddress(CONTRACT_ADDRESS)} ↗
          </a>
        ) : (
          <span>Contract not configured</span>
        )}
      </footer>

      {tx && (
        <aside
          className={`toast toast-${tx.status}`}
          role="status"
          aria-live="polite"
        >
          <span className="toast-icon">
            {tx.status === "success" ? (
              "✓"
            ) : tx.status === "error" ? (
              "!"
            ) : (
              <span className="spinner" />
            )}
          </span>
          <div className="toast-body">
            <strong>
              {tx.label} ·{" "}
              {tx.status === "wallet"
                ? "waiting for wallet confirmation"
                : tx.status === "pending"
                  ? "transaction processing"
                  : tx.status === "success"
                    ? "confirmed"
                    : "failed"}
            </strong>
            {tx.message && <p>{tx.message}</p>}
            {tx.hash && (
              <a
                href={`${EXPLORER}/tx/${tx.hash}`}
                target="_blank"
                rel="noreferrer"
              >
                View on Etherscan ↗
              </a>
            )}
          </div>
          <button
            className="toast-close"
            aria-label="Dismiss notification"
            onClick={() => setTx(null)}
          >
            ×
          </button>
        </aside>
      )}
    </div>
  );
}
