import { afterEach } from "vitest";
import { describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { CreateProject, ProjectDetails } from "../../src/App.jsx";

describe("CreateProject milestone editor", () => {
  afterEach(() => cleanup());
  const renderCreate = () =>
    render(
      <CreateProject
        ready
        busy={false}
        transact={async () => true}
        onCreated={() => {}}
      />,
    );

  it("starts with two rows totalling one hundred percent", () => {
    renderCreate();
    expect(screen.getAllByLabelText(/percentage/)).toHaveLength(2);
    expect(screen.getByText("Total 100% · ready")).toBeTruthy();
  });

  it("adds a third milestone and reflects an invalid total", () => {
    renderCreate();
    fireEvent.click(screen.getByRole("button", { name: "Add milestone" }));
    expect(screen.getAllByLabelText(/percentage/)).toHaveLength(3);

    fireEvent.change(screen.getByLabelText("Milestone 3 percentage"), {
      target: { value: "50" },
    });
    expect(screen.getByText("Total 150% · must equal 100")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Milestone 3 percentage"), {
      target: { value: "10" },
    });
    expect(screen.getByText("Total 110% · must equal 100")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove milestone 3" }));
    expect(screen.getAllByLabelText(/percentage/)).toHaveLength(2);
    expect(screen.getByText("Total 100% · ready")).toBeTruthy();
  });

  it("limits the editor to ten milestones", () => {
    renderCreate();
    const add = screen.getByRole("button", { name: "Add milestone" });
    for (let i = 0; i < 8; i++) fireEvent.click(add);
    expect(screen.getAllByLabelText(/percentage/)).toHaveLength(10);
    expect(add.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Remove milestone 10" }));
    expect(screen.getAllByLabelText(/percentage/)).toHaveLength(9);
    expect(add.disabled).toBe(false);
  });
});

describe("ProjectDetails milestone amounts", () => {
  afterEach(() => cleanup());
  const creator = "0x9b824CA674432B390E30A5164a76c04EeAa8f686";

  function milestone(pct) {
    return {
      goal: `Stage ${pct}`,
      evidence: "",
      evidenceCid: "0x" + "ab".repeat(32),
      approvalWeight: 0n,
      withdrawnAmount: 0n,
      submittedAt: 0n,
      openedAt: 900n,
      pct: BigInt(pct),
      submitted: false,
      approved: false,
      withdrawn: false,
    };
  }

  it("shows the final milestone's escrow remainder instead of its floor share", () => {
    render(
      <ProjectDetails
        data={{
          id: 1n,
          account: creator,
          blockTimestamp: 1000n,
          project: {
            creator,
            name: "Rounding project",
            description: "Checks the final stage payout",
            target: 7n,
            deadline: 1200n,
            totalRaised: 7n,
            escrowBalance: 7n,
            status: 1n,
            currentMilestone: 0n,
            successfulAt: 900n,
          },
          milestones: [milestone(10), milestone(30), milestone(30), milestone(30)],
          contribution: 0n,
          refunded: false,
          approvals: [false, false, false, false],
          milestoneWindow: null,
          expiredRefundAmount: 0n,
          claimablePayout: 0n,
        }}
        account={creator}
        ready
        busy={false}
        now={1000}
        transact={async () => true}
        onClose={() => {}}
      />,
    );

    const stageBudgets = screen.getAllByText(/Stage budget:/);
    expect(stageBudgets).toHaveLength(4);
    expect(stageBudgets[0].textContent).toContain("0.0 ETH");
    expect(stageBudgets[1].textContent).toContain("0.000000000000000002 ETH");
    expect(stageBudgets[2].textContent).toContain("0.000000000000000002 ETH");
    expect(stageBudgets[3].textContent).toContain("0.000000000000000003 ETH");
  });
});
