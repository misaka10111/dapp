import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

import {
  buildEvidencePackage,
  readBrowserFile,
  verifyContent,
} from "../../src/ipfs.js";
import { pinEvidence } from "../../src/relay.js";
import EvidenceForm from "../../src/EvidenceForm.jsx";
import EvidenceView from "../../src/EvidenceView.jsx";

vi.mock("../../src/ipfs.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    buildEvidencePackage: vi.fn(),
    readBrowserFile: vi.fn(),
    verifyContent: vi.fn(),
  };
});
vi.mock("../../src/relay.js", () => ({ pinEvidence: vi.fn() }));

const DIGEST = "0x" + "ab".repeat(32);
const PKG = {
  car: new Uint8Array([1, 2, 3]),
  digestHex: DIGEST,
  cidV0: "QmTestCid0123456789",
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => act(async () => {
  await Promise.resolve();
});

function renderForm(onSubmit = vi.fn()) {
  render(
    <EvidenceForm index={0} ready busy={false} onSubmit={onSubmit} />,
  );
  fireEvent.change(screen.getByLabelText(/What did you deliver/), {
    target: { value: "  Original summary  " },
  });
  fireEvent.change(screen.getByLabelText(/Evidence files/), {
    target: { files: [new File(["x"], "report.txt")] },
  });
  return onSubmit;
}

describe("EvidenceForm packaging race", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  it("locks inputs while pinning and submits the packaged summary snapshot", async () => {
    readBrowserFile.mockResolvedValue({
      name: "report.txt",
      bytes: new Uint8Array([120]),
    });
    buildEvidencePackage.mockResolvedValue(PKG);
    const pin = deferred();
    pinEvidence.mockReturnValue(pin.promise);
    const onSubmit = renderForm();

    fireEvent.click(
      screen.getByRole("button", { name: "1. Package & pin to IPFS" }),
    );
    await flush();
    await flush();
    expect(pinEvidence).toHaveBeenCalledWith("", PKG.car, DIGEST, "");
    // The fieldset locks every input while the package is in flight.
    expect(
      screen.getByLabelText(/What did you deliver/).closest("fieldset").disabled,
    ).toBe(true);

    pin.resolve({ digest: DIGEST, cid: "QmPinned", isDuplicate: false });
    await flush();
    await flush();
    // jsdom does not run the form submission algorithm on button clicks.
    fireEvent.submit(
      screen
        .getByRole("button", { name: "2. Submit evidence on-chain" })
        .closest("form"),
    );
    await flush();
    // The on-chain text is the packaged snapshot, trimmed, not live form state.
    expect(onSubmit).toHaveBeenCalledWith(0, DIGEST, "Original summary");
  });

  it("discards a stale prepare when the summary changes during file reading", async () => {
    const reading = deferred();
    readBrowserFile.mockReturnValue(reading.promise);
    renderForm();

    fireEvent.click(
      screen.getByRole("button", { name: "1. Package & pin to IPFS" }),
    );
    // File reading has not locked the form yet; editing resets the package.
    fireEvent.change(screen.getByLabelText(/What did you deliver/), {
      target: { value: "Edited while reading" },
    });
    reading.resolve({ name: "report.txt", bytes: new Uint8Array([120]) });
    await flush();
    await flush();

    expect(buildEvidencePackage).not.toHaveBeenCalled();
    expect(pinEvidence).not.toHaveBeenCalled();
    expect(screen.queryByText(/Package pinned/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "1. Package & pin to IPFS" }),
    ).toBeTruthy();
  });
});

describe("EvidenceView verification semantics", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => cleanup());

  const renderView = () =>
    render(<EvidenceView evidence="Delivered" digest={DIGEST} />);

  it("distinguishes an unreachable gateway from a content mismatch", async () => {
    verifyContent.mockRejectedValue(new Error("All gateways failed"));
    renderView();
    fireEvent.click(screen.getByRole("button", { name: "Verify content" }));
    await flush();
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Could not verify");
    expect(status.textContent).toContain("All gateways failed");
    expect(status.className).toContain("unverified");
  });

  it("reports a verified match with its scope and block count", async () => {
    verifyContent.mockResolvedValue({
      match: true,
      scope: "full-dag",
      gateway: "ipfs.io",
      checkedBlocks: 3,
    });
    renderView();
    fireEvent.click(screen.getByRole("button", { name: "Verify content" }));
    await flush();
    expect(screen.getByRole("status").textContent).toContain(
      "✓ Match · full-dag · 3 block(s) via ipfs.io",
    );
  });

  it("keeps a real hash mismatch on the mismatch path", async () => {
    verifyContent.mockResolvedValue({
      match: false,
      scope: "full-dag",
      gateway: "dweb.link",
      checkedBlocks: 1,
      reason: "Block hash mismatch",
    });
    renderView();
    fireEvent.click(screen.getByRole("button", { name: "Verify content" }));
    await flush();
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("✗ Mismatch · Block hash mismatch");
    expect(status.className).toContain("mismatch");
  });
});
