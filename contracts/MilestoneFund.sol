// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title MilestoneFund - contribution-weighted crowdfunding with configurable milestones.
/// @notice Creators choose the number of milestones and the percentage of funds released
/// at each one (integer percentages summing to 100). v2 evidence uses content addressing:
/// the SHA-256 digest of the IPFS evidence package is stored on-chain instead of a mutable
/// URL. No owner, admin withdrawal, or fee. Anyone can release an approved milestone. Only
/// the creator can claim the released payout.
contract MilestoneFund {
    enum ProjectStatus { Funding, Successful, Failed, Completed, Expired }

    struct Project {
        address payable creator;
        string name;
        string description;
        uint256 target;
        uint256 deadline;
        uint256 totalRaised;
        uint256 escrowBalance;
        ProjectStatus status;
        uint8 currentMilestone;
        uint256 successfulAt;
    }

    struct Milestone {
        string goal;
        string evidence;
        // SHA-256 digest of the IPFS evidence package (UnixFS directory, dag-pb).
        // Full CID is reconstructed as multihash 0x1220 ++ this digest.
        bytes32 evidenceCid;
        uint256 approvalWeight;
        // The amount released from escrow, including funds credited for later claim.
        uint256 withdrawnAmount;
        uint256 submittedAt;
        uint256 openedAt;
        // Percentage of totalRaised released at this milestone; all pcts sum to 100.
        uint16 pct;
        bool submitted;
        bool approved;
        bool withdrawn;
    }

    /// @notice How long backers have to approve after evidence is submitted.
    /// @dev Fixed at deployment and immutable afterwards, so the rules cannot be
    /// changed later by anyone. A short value is useful for demos.
    uint256 public immutable APPROVAL_TIMEOUT;
    /// @notice How long the creator has to submit evidence after each milestone opens.
    uint256 public immutable SUBMISSION_TIMEOUT;

    /// @notice Inclusive bounds for the number of milestones per project.
    uint8 public constant MIN_MILESTONES = 1;
    uint8 public constant MAX_MILESTONES = 10;

    /// @notice Data-access ABI version. The frontend refuses to connect when it differs.
    function contractVersion() external pure returns (uint16) {
        return 2;
    }

    uint256 public projectCount;
    mapping(uint256 => Project) private projects;
    mapping(uint256 => Milestone[]) private milestones;
    mapping(uint256 => mapping(address => uint256)) public contributions;
    mapping(uint256 => mapping(uint8 => mapping(address => bool))) public hasApproved;
    mapping(uint256 => mapping(address => bool)) public refunded;
    bool private entered;
    mapping(uint256 => uint256) private expiredRefundPools;
    mapping(uint256 => uint256) public claimablePayouts;

    event ProjectCreated(uint256 indexed projectId, address indexed creator, uint256 target, uint256 deadline);
    event ContributionReceived(uint256 indexed projectId, address indexed backer, uint256 amount);
    event FundingSuccessful(uint256 indexed projectId, uint256 totalRaised);
    event FundingFailed(uint256 indexed projectId);
    event EvidenceSubmitted(uint256 indexed projectId, uint8 indexed milestone, string evidence, bytes32 evidenceCid);
    event ApprovalCast(uint256 indexed projectId, uint8 indexed milestone, address indexed backer, uint256 weight);
    event MilestoneApproved(uint256 indexed projectId, uint8 indexed milestone);
    event MilestoneReleased(uint256 indexed projectId, uint8 indexed milestone, uint256 amount);
    event FundsWithdrawn(uint256 indexed projectId, uint8 indexed milestone, uint256 amount);
    event PayoutClaimed(uint256 indexed projectId, address indexed recipient, uint256 amount);
    event ProjectCompleted(uint256 indexed projectId);
    event RefundClaimed(uint256 indexed projectId, address indexed backer, uint256 amount);
    event ExcessRefunded(uint256 indexed projectId, address indexed backer, uint256 amount);
    event ProjectExpired(uint256 indexed projectId);

    modifier validProject(uint256 projectId) {
        require(projectId < projectCount, "Unknown project");
        _;
    }

    modifier nonReentrant() {
        require(!entered, "Reentrant call");
        entered = true;
        _;
        entered = false;
    }

    /// @param approvalTimeout seconds backers have to approve submitted evidence
    /// @param submissionTimeout seconds the creator has to submit evidence
    constructor(uint256 approvalTimeout, uint256 submissionTimeout) {
        require(approvalTimeout > 0 && approvalTimeout <= 30 days, "Invalid approval timeout");
        require(submissionTimeout > 0 && submissionTimeout <= 30 days, "Invalid submission timeout");
        APPROVAL_TIMEOUT = approvalTimeout;
        SUBMISSION_TIMEOUT = submissionTimeout;
    }

    function createProject(
        string calldata name,
        string calldata description,
        uint256 target,
        uint256 deadline,
        string[] calldata goals,
        uint16[] calldata pcts
    ) external returns (uint256 projectId) {
        require(bytes(name).length > 0 && bytes(name).length <= 120, "Invalid name");
        require(bytes(description).length > 0 && bytes(description).length <= 4000, "Invalid description");
        require(target > 0, "Target must be positive");
        require(deadline > block.timestamp, "Deadline must be future");
        require(goals.length == pcts.length, "Milestone data mismatch");
        require(goals.length >= MIN_MILESTONES && goals.length <= MAX_MILESTONES, "Invalid milestone count");

        uint256 totalPct;
        for (uint256 i = 0; i < goals.length; i++) {
            require(bytes(goals[i]).length > 0 && bytes(goals[i]).length <= 2000, "Invalid goal");
            require(pcts[i] >= 1 && pcts[i] <= 100, "Invalid percentage");
            totalPct += pcts[i];
        }
        require(totalPct == 100, "Percentages must sum to 100");

        projectId = projectCount++;
        projects[projectId] = Project(payable(msg.sender), name, description, target, deadline, 0, 0, ProjectStatus.Funding, 0, 0);
        for (uint256 i = 0; i < goals.length; i++) {
            milestones[projectId].push(
                Milestone({
                    goal: goals[i],
                    evidence: "",
                    evidenceCid: bytes32(0),
                    approvalWeight: 0,
                    withdrawnAmount: 0,
                    submittedAt: 0,
                    openedAt: 0,
                    pct: pcts[i],
                    submitted: false,
                    approved: false,
                    withdrawn: false
                })
            );
        }
        emit ProjectCreated(projectId, msg.sender, target, deadline);
    }

    /// @notice Contributions are capped at the target. Anything above the remaining
    /// amount is returned in the same transaction, so totalRaised never exceeds target.
    function contribute(uint256 projectId) external payable validProject(projectId) nonReentrant {
        Project storage p = projects[projectId];
        require(p.status == ProjectStatus.Funding, "Funding closed");
        require(block.timestamp < p.deadline, "Deadline reached");
        require(msg.sender != p.creator, "Creator cannot contribute");
        require(msg.value > 0, "Contribution must be positive");
        uint256 remaining = p.target - p.totalRaised;
        uint256 accepted = msg.value > remaining ? remaining : msg.value;
        uint256 excess = msg.value - accepted;
        contributions[projectId][msg.sender] += accepted;
        p.totalRaised += accepted;
        p.escrowBalance += accepted;
        emit ContributionReceived(projectId, msg.sender, accepted);
        // Accounting is committed before the external call; a failed refund reverts everything.
        if (excess > 0) {
            (bool ok,) = payable(msg.sender).call{value: excess}("");
            require(ok, "Excess refund failed");
            emit ExcessRefunded(projectId, msg.sender, excess);
        }
        if (p.totalRaised == p.target) {
            p.successfulAt = block.timestamp;
            p.status = ProjectStatus.Successful;
            milestones[projectId][0].openedAt = block.timestamp;
            emit FundingSuccessful(projectId, p.totalRaised);
        }
    }

    /// @notice Anyone may explicitly finalize an expired, unsuccessful campaign.
    function finalizeFunding(uint256 projectId) external validProject(projectId) {
        Project storage p = projects[projectId];
        require(p.status == ProjectStatus.Funding, "Funding closed");
        require(block.timestamp >= p.deadline, "Deadline not reached");
        p.status = ProjectStatus.Failed;
        emit FundingFailed(projectId);
    }

    /// @notice evidenceCid is the SHA-256 digest of the IPFS evidence package.
    /// The full CID is reconstructed off-chain as multihash 0x1220 ++ digest (dag-pb).
    function submitEvidence(uint256 projectId, uint8 milestone, string calldata evidence, bytes32 evidenceCid)
        external validProject(projectId)
    {
        Project storage p = projects[projectId];
        require(msg.sender == p.creator, "Creator only");
        require(p.status == ProjectStatus.Successful, "Project not successful");
        require(_isCurrentMilestone(projectId, milestone, p), "Wrong milestone");
        Milestone storage m = milestones[projectId][milestone];
        require(!m.submitted, "Evidence already submitted");
        require(block.timestamp < _milestoneDeadline(p, m), "Submission window closed");
        require(bytes(evidence).length > 0 && bytes(evidence).length <= 4000, "Invalid evidence");
        require(evidenceCid != bytes32(0), "Missing evidence CID");
        m.evidence = evidence;
        m.evidenceCid = evidenceCid;
        m.submitted = true;
        m.submittedAt = block.timestamp;
        emit EvidenceSubmitted(projectId, milestone, evidence, evidenceCid);
    }

    function approveMilestone(uint256 projectId, uint8 milestone) external validProject(projectId) {
        Project storage p = projects[projectId];
        require(p.status == ProjectStatus.Successful, "Project not successful");
        require(_isCurrentMilestone(projectId, milestone, p), "Wrong milestone");
        Milestone storage m = milestones[projectId][milestone];
        require(m.submitted && !m.approved, "Approval not open");
        require(block.timestamp < _milestoneDeadline(p, m), "Approval window closed");
        uint256 weight = contributions[projectId][msg.sender];
        require(weight > 0, "Backers only");
        require(!hasApproved[projectId][milestone][msg.sender], "Already approved");
        hasApproved[projectId][milestone][msg.sender] = true;
        m.approvalWeight += weight;
        emit ApprovalCast(projectId, milestone, msg.sender, weight);
        // Equivalent to weight * 2 > total, without multiplication overflow.
        if (m.approvalWeight > p.totalRaised / 2) {
            m.approved = true;
            emit MilestoneApproved(projectId, milestone);
        }
    }

    /// @notice Release and pay an approved milestone to the creator in one transaction.
    function withdrawMilestone(uint256 projectId, uint8 milestone) external validProject(projectId) nonReentrant {
        Project storage p = projects[projectId];
        require(msg.sender == p.creator, "Creator only");
        uint256 amount = _releaseMilestone(projectId, milestone, p);
        emit FundsWithdrawn(projectId, milestone, amount);
        _sendPayout(p.creator, amount);
    }

    /// @notice Advance an approved milestone and credit its payout without sending ETH.
    function releaseMilestone(uint256 projectId, uint8 milestone) external validProject(projectId) nonReentrant {
        uint256 amount = _releaseMilestone(projectId, milestone, projects[projectId]);
        claimablePayouts[projectId] += amount;
        emit MilestoneReleased(projectId, milestone, amount);
    }

    /// @notice The creator can collect the project's released payouts at a chosen address.
    function claimPayout(uint256 projectId, address payable recipient) external validProject(projectId) nonReentrant {
        require(msg.sender == projects[projectId].creator, "Creator only");
        require(recipient != address(0), "Invalid payout recipient");
        uint256 amount = claimablePayouts[projectId];
        require(amount > 0, "No payout available");
        claimablePayouts[projectId] = 0;
        emit PayoutClaimed(projectId, recipient, amount);
        _sendPayout(recipient, amount);
    }

    function _isCurrentMilestone(uint256 projectId, uint8 milestone, Project storage p)
        private view returns (bool)
    {
        return milestone < milestones[projectId].length && milestone == p.currentMilestone;
    }

    function _releaseMilestone(uint256 projectId, uint8 milestone, Project storage p)
        private returns (uint256 amount)
    {
        require(p.status == ProjectStatus.Successful, "Project not successful");
        require(_isCurrentMilestone(projectId, milestone, p), "Wrong milestone");
        Milestone storage m = milestones[projectId][milestone];
        require(m.approved && !m.withdrawn, "Milestone not withdrawable");
        // Every stage except the last takes its rounded share; the last stage clears
        // escrow, absorbing the rounding dust so total payouts equal totalRaised.
        amount = milestone == milestones[projectId].length - 1
            ? p.escrowBalance
            : (p.totalRaised * uint256(m.pct)) / 100;
        m.withdrawn = true;
        m.withdrawnAmount = amount;
        p.escrowBalance -= amount;
        p.currentMilestone++;
        if (p.currentMilestone == milestones[projectId].length) {
            p.status = ProjectStatus.Completed;
            emit ProjectCompleted(projectId);
        } else {
            milestones[projectId][p.currentMilestone].openedAt = block.timestamp;
        }
    }

    function _sendPayout(address payable recipient, uint256 amount) private {
        if (amount == 0) return;
        (bool sent,) = recipient.call{value: amount}("");
        require(sent, "ETH transfer failed");
    }

    function claimRefund(uint256 projectId) external validProject(projectId) nonReentrant {
        Project storage p = projects[projectId];
        require(p.status == ProjectStatus.Failed, "Project not failed");
        uint256 amount = contributions[projectId][msg.sender];
        require(amount > 0 && !refunded[projectId][msg.sender], "No refund available");
        refunded[projectId][msg.sender] = true;
        p.escrowBalance -= amount;
        emit RefundClaimed(projectId, msg.sender, amount);
        (bool sent,) = payable(msg.sender).call{value: amount}("");
        require(sent, "ETH transfer failed");
    }

    /// @notice Reclaim a share of the remaining escrow when the current milestone times
    /// out: either backers did not approve submitted evidence, or the creator never
    /// submitted it. Each share uses the same pool, frozen before the first refund.
    function claimExpiredRefund(uint256 projectId) external validProject(projectId) nonReentrant {
        Project storage p = projects[projectId];
        string memory blocker = _expiredRefundBlocker(projectId, p);
        require(bytes(blocker).length == 0, blocker);
        uint256 amount = _expiredRefundAmount(projectId, p, msg.sender);
        require(amount > 0, "No refund available");

        refunded[projectId][msg.sender] = true;
        if (p.status == ProjectStatus.Successful) {
            expiredRefundPools[projectId] = p.escrowBalance;
            p.status = ProjectStatus.Expired;
            emit ProjectExpired(projectId);
        }
        p.escrowBalance -= amount;
        emit RefundClaimed(projectId, msg.sender, amount);
        (bool sent,) = payable(msg.sender).call{value: amount}("");
        require(sent, "ETH transfer failed");
    }

    /// @notice Returns the claimable expiry refund in wei, or zero if none is available.
    function getExpiredRefundAmount(uint256 projectId, address backer)
        external view validProject(projectId) returns (uint256)
    {
        Project storage p = projects[projectId];
        if (bytes(_expiredRefundBlocker(projectId, p)).length != 0) return 0;
        return _expiredRefundAmount(projectId, p, backer);
    }

    /// @notice The current submission or approval deadline and whether the window is open.
    /// @dev A zero deadline means there is no pending submission or approval.
    function getMilestoneWindow(uint256 projectId)
        external view validProject(projectId) returns (uint256 deadline, bool open)
    {
        Project storage p = projects[projectId];
        if (p.status != ProjectStatus.Successful && p.status != ProjectStatus.Expired) return (0, false);
        Milestone storage m = milestones[projectId][p.currentMilestone];
        if (m.approved) return (0, false);
        deadline = _milestoneDeadline(p, m);
        open = block.timestamp < deadline;
    }

    function _expiredRefundBlocker(uint256 projectId, Project storage p) private view returns (string memory) {
        if (p.status != ProjectStatus.Successful && p.status != ProjectStatus.Expired) return "Project not active";
        if (p.currentMilestone >= milestones[projectId].length) return "Project completed";
        Milestone storage m = milestones[projectId][p.currentMilestone];
        if (m.approved) return "Milestone already approved";
        if (block.timestamp < _milestoneDeadline(p, m)) {
            return m.submitted ? "Approval window still open" : "Submission window still open";
        }
        return "";
    }

    function _milestoneDeadline(Project storage p, Milestone storage m) private view returns (uint256) {
        if (m.submitted) return m.submittedAt + APPROVAL_TIMEOUT;
        uint256 openedAt = m.openedAt;
        if (openedAt == 0) openedAt = p.successfulAt;
        return openedAt + SUBMISSION_TIMEOUT;
    }

    function _expiredRefundAmount(uint256 projectId, Project storage p, address backer) private view returns (uint256) {
        if (refunded[projectId][backer]) return 0;
        uint256 pool = p.status == ProjectStatus.Expired ? expiredRefundPools[projectId] : p.escrowBalance;
        return contributions[projectId][backer] * pool / p.totalRaised;
    }

    function getProject(uint256 projectId) external view validProject(projectId) returns (Project memory) {
        return projects[projectId];
    }

    /// @notice One call for the connected backer's contribution, refund flag and votes.
    function getBackerState(uint256 projectId, address backer)
        external view validProject(projectId)
        returns (uint256 contribution, bool hasRefunded, bool[] memory approvals)
    {
        bool[] memory votes = new bool[](milestones[projectId].length);
        for (uint256 i = 0; i < votes.length; i++) {
            votes[i] = hasApproved[projectId][uint8(i)][backer];
        }
        return (contributions[projectId][backer], refunded[projectId][backer], votes);
    }

    function getMilestoneCount(uint256 projectId) external view validProject(projectId) returns (uint256) {
        return milestones[projectId].length;
    }

    function getMilestone(uint256 projectId, uint8 milestone)
        external view validProject(projectId) returns (Milestone memory)
    {
        require(milestone < milestones[projectId].length, "Invalid milestone");
        return milestones[projectId][milestone];
    }
}
