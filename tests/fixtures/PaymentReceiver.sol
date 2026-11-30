// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "MilestoneFund.sol";

// Local-test fixture: verifies that a rejected ETH transfer rolls back accounting.
contract PaymentReceiver {
    MilestoneFund public immutable fund;
    address private immutable owner;
    bool public rejectPayments = true;
    bytes32 private constant EVIDENCE_CID = bytes32(uint256(0xAB));

    constructor(address fundAddress) {
        fund = MilestoneFund(fundAddress);
        owner = msg.sender;
    }

    function create(uint256 target, uint256 deadline) external {
        string[] memory goals = new string[](2);
        goals[0] = "First";
        goals[1] = "Second";
        uint16[] memory pcts = new uint16[](2);
        pcts[0] = 40;
        pcts[1] = 60;
        fund.createProject("Receiver project", "Transfer rollback test", target, deadline, goals, pcts);
    }
    function contribute(uint256 projectId) external payable { fund.contribute{value: msg.value}(projectId); }
    function evidence(uint256 projectId) external { fund.submitEvidence(projectId, 0, "Delivered", EVIDENCE_CID); }
    function evidenceFor(uint256 projectId, uint8 milestone) external { fund.submitEvidence(projectId, milestone, "Delivered", EVIDENCE_CID); }
    function withdraw(uint256 projectId) external { fund.withdrawMilestone(projectId, 0); }
    function withdrawFor(uint256 projectId, uint8 milestone) external { fund.withdrawMilestone(projectId, milestone); }
    function claimPayoutTo(uint256 projectId, address payable recipient) external {
        require(msg.sender == owner, "Receiver owner only");
        fund.claimPayout(projectId, recipient);
    }
    function refund(uint256 projectId) external { fund.claimRefund(projectId); }
    function expiredRefund(uint256 projectId) external { fund.claimExpiredRefund(projectId); }
    function allowPayments() external { rejectPayments = false; }
    receive() external payable { require(!rejectPayments, "Receiver rejected ETH"); }
}
