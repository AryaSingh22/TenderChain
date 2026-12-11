// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev Test helper: stands in for TenderRegistry and BidManager so DisputeResolution
///      unit tests can set up awarded tenders and bidders directly.
contract MockTenderAwards {
    mapping(uint256 => address) public winners;
    mapping(uint256 => uint256) public awardedAts;
    mapping(uint256 => mapping(address => bytes32)) public commits;
    address public bidManagerOverride;
    bool public useOverride;

    function award(uint256 tenderId, address winner) external {
        winners[tenderId] = winner;
        awardedAts[tenderId] = block.timestamp;
    }

    function addBidder(uint256 tenderId, address bidder) external {
        commits[tenderId][bidder] = keccak256(abi.encode(tenderId, bidder));
    }

    function setBidManager(address bm) external {
        bidManagerOverride = bm;
        useOverride = true;
    }

    function awardInfo(uint256 tenderId) external view returns (address, uint256) {
        return (winners[tenderId], awardedAts[tenderId]);
    }

    function bidManager() external view returns (address) {
        return useOverride ? bidManagerOverride : address(this);
    }

    function getCommitment(uint256 tenderId, address bidder) external view returns (bytes32) {
        return commits[tenderId][bidder];
    }
}
