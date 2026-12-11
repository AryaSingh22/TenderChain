// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @dev The TenderRegistry views an appeal is checked against.
interface ITenderAwards {
    function awardInfo(uint256 tenderId) external view returns (address winner, uint256 awardedAt);
    function bidManager() external view returns (address);
}

/// @dev The BidManager view used to check that the appellant bid on the tender.
interface IBidCommitments {
    function getCommitment(uint256 tenderId, address bidder) external view returns (bytes32);
}

/**
 * @title DisputeResolution
 * @notice Handles appeals and dispute resolution for procurement awards.
 * @dev Only a contractor who bid on a tender (and did not win it) can appeal, and only
 *      within 72 hours of the award.
 *      A 3-member dispute panel votes; majority decision is auto-executed.
 */
contract DisputeResolution is AccessControl, ReentrancyGuard {
    // ──────────────────────────── Roles ────────────────────────────
    bytes32 public constant PANEL_MEMBER_ROLE = keccak256("PANEL_MEMBER_ROLE");

    // ──────────────────────────── Enums ────────────────────────────
    enum AppealStatus { FILED, UNDER_REVIEW, APPROVED, REJECTED }

    // ──────────────────────────── Constants ────────────────────────
    uint256 public constant APPEAL_WINDOW = 72 hours;
    uint256 public constant REQUIRED_VOTES = 2; // 2 of 3 majority
    uint256 public constant MIN_APPEAL_BOND = 0.01 ether;

    // ──────────────────────────── Structs ──────────────────────────
    struct Appeal {
        uint256 appealId;
        uint256 tenderId;
        address appellant; // contractor who filed the appeal
        string reason;
        uint256 bond;
        AppealStatus status;
        uint256 filedAt;
        uint256 resolvedAt;
        uint256 approveVotes;
        uint256 rejectVotes;
    }

    // ──────────────────────────── State ────────────────────────────
    uint256 public appealCount;
    mapping(uint256 => Appeal) public appeals;
    mapping(uint256 => mapping(address => bool)) public hasVoted;

    /// @dev tenderId => has active appeal
    mapping(uint256 => bool) public hasActiveAppeal;

    /// @dev Protocol treasury for forfeited bonds
    address public treasury;

    /// @notice TenderRegistry that awards are read from
    ITenderAwards public immutable tenderRegistry;

    /// @dev Bonds that could not be sent directly (e.g. the receiver reverts); claim with withdraw()
    mapping(address => uint256) public pendingWithdrawals;

    // ──────────────────────────── Events ───────────────────────────
    event AppealFiled(uint256 indexed appealId, uint256 indexed tenderId, address indexed appellant, uint256 bond);
    event AppealVoted(uint256 indexed appealId, address indexed panelMember, bool approved);
    event AppealResolved(uint256 indexed appealId, AppealStatus result);
    event BondReturned(uint256 indexed appealId, address indexed appellant, uint256 amount);
    event PaymentDeferred(address indexed to, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);
    event BondForfeited(uint256 indexed appealId, uint256 amount);

    // ──────────────────────────── Errors ───────────────────────────
    error AppealWindowClosed(uint256 tenderId);
    error AppealAlreadyExists(uint256 tenderId);
    error InsufficientBond(uint256 sent, uint256 required);
    error NotAppealant(uint256 appealId);
    error AppealNotActive(uint256 appealId);
    error AlreadyVoted(uint256 appealId, address voter);
    error TenderNotAwarded(uint256 tenderId);
    error WinnerCannotAppeal(uint256 tenderId);
    error NotABidder(uint256 tenderId, address caller);

    // ──────────────────────────── Constructor ──────────────────────
    constructor(address _admin, address _treasury, address _tenderRegistry) {
        require(
            _admin != address(0) && _treasury != address(0) && _tenderRegistry != address(0),
            "Zero address"
        );
        tenderRegistry = ITenderAwards(_tenderRegistry);
        _grantRole(DEFAULT_ADMIN_ROLE, _admin);
        _grantRole(PANEL_MEMBER_ROLE, _admin);
        treasury = _treasury;
    }

    // ──────────────────────────── Functions ────────────────────────

    /**
     * @notice File an appeal against a tender award.
     * @dev The tender must be awarded, the appeal must come within APPEAL_WINDOW of the award,
     *      and the caller must have bid on the tender without winning it.
     * @param _tenderId The tender being appealed
     * @param _reason Reason for the appeal
     */
    function fileAppeal(uint256 _tenderId, string calldata _reason)
        external
        payable
        nonReentrant
    {
        if (msg.value < MIN_APPEAL_BOND)
            revert InsufficientBond(msg.value, MIN_APPEAL_BOND);
        if (hasActiveAppeal[_tenderId])
            revert AppealAlreadyExists(_tenderId);

        (address winner, uint256 awardedAt) = tenderRegistry.awardInfo(_tenderId);
        if (awardedAt == 0) revert TenderNotAwarded(_tenderId);
        if (block.timestamp > awardedAt + APPEAL_WINDOW) revert AppealWindowClosed(_tenderId);
        if (msg.sender == winner) revert WinnerCannotAppeal(_tenderId);

        address bids = tenderRegistry.bidManager();
        if (bids == address(0) || IBidCommitments(bids).getCommitment(_tenderId, msg.sender) == bytes32(0))
            revert NotABidder(_tenderId, msg.sender);

        appealCount++;
        uint256 newId = appealCount;

        appeals[newId] = Appeal({
            appealId: newId,
            tenderId: _tenderId,
            appellant: msg.sender,
            reason: _reason,
            bond: msg.value,
            status: AppealStatus.FILED,
            filedAt: block.timestamp,
            resolvedAt: 0,
            approveVotes: 0,
            rejectVotes: 0
        });

        hasActiveAppeal[_tenderId] = true;

        emit AppealFiled(newId, _tenderId, msg.sender, msg.value);
    }

    /**
     * @notice Panel member votes on an appeal.
     * @param _appealId The appeal to vote on
     * @param _approve True = sustain appeal, false = reject
     */
    function voteOnAppeal(uint256 _appealId, bool _approve)
        external
        onlyRole(PANEL_MEMBER_ROLE)
        nonReentrant
    {
        Appeal storage appeal = appeals[_appealId];
        require(appeal.appealId != 0, "Appeal not found");

        if (appeal.status != AppealStatus.FILED && appeal.status != AppealStatus.UNDER_REVIEW)
            revert AppealNotActive(_appealId);

        if (hasVoted[_appealId][msg.sender])
            revert AlreadyVoted(_appealId, msg.sender);

        hasVoted[_appealId][msg.sender] = true;
        appeal.status = AppealStatus.UNDER_REVIEW;

        if (_approve) {
            appeal.approveVotes++;
        } else {
            appeal.rejectVotes++;
        }

        emit AppealVoted(_appealId, msg.sender, _approve);

        // Check if decision reached (2 of 3)
        if (appeal.approveVotes >= REQUIRED_VOTES) {
            _resolveAppeal(_appealId, true);
        } else if (appeal.rejectVotes >= REQUIRED_VOTES) {
            _resolveAppeal(_appealId, false);
        }
    }

    function _resolveAppeal(uint256 _appealId, bool _approved) internal {
        Appeal storage appeal = appeals[_appealId];
        appeal.resolvedAt = block.timestamp;
        hasActiveAppeal[appeal.tenderId] = false;

        if (_approved) {
            appeal.status = AppealStatus.APPROVED;
            // Return bond to appellant
            _pay(appeal.appellant, appeal.bond);
            emit BondReturned(_appealId, appeal.appellant, appeal.bond);
        } else {
            appeal.status = AppealStatus.REJECTED;
            // Forfeit bond to treasury
            _pay(treasury, appeal.bond);
            emit BondForfeited(_appealId, appeal.bond);
        }

        emit AppealResolved(_appealId, appeal.status);
    }

    /**
     * @dev Sends ETH, and if the receiver rejects it, records it for withdraw() instead of
     *      reverting. A reverting receiver used to block the deciding vote, so the appeal
     *      stayed open forever and no one could appeal that tender again.
     */
    function _pay(address _to, uint256 _amount) internal {
        (bool sent, ) = _to.call{value: _amount, gas: 50_000}("");
        if (!sent) {
            pendingWithdrawals[_to] += _amount;
            emit PaymentDeferred(_to, _amount);
        }
    }

    /**
     * @notice Claim bonds that could not be sent directly.
     */
    function withdraw() external nonReentrant {
        uint256 amount = pendingWithdrawals[msg.sender];
        require(amount > 0, "Nothing to withdraw");
        pendingWithdrawals[msg.sender] = 0;
        (bool sent, ) = msg.sender.call{value: amount}("");
        require(sent, "Withdraw failed");
        emit Withdrawn(msg.sender, amount);
    }

    /**
     * @notice Get appeal details.
     */
    function getAppeal(uint256 _appealId) external view returns (Appeal memory) {
        require(_appealId > 0 && _appealId <= appealCount, "Invalid appeal");
        return appeals[_appealId];
    }
}
