// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IDisputeResolution {
    function fileAppeal(uint256 tenderId, string calldata reason) external payable;
    function withdraw() external;
}

/// @dev Test helper: an appellant contract that can be set to refuse ETH.
contract RejectingReceiver {
    bool public accept;
    IDisputeResolution public immutable dispute;

    constructor(address _dispute) {
        dispute = IDisputeResolution(_dispute);
    }

    function setAccept(bool _accept) external {
        accept = _accept;
    }

    function fileAppeal(uint256 _tenderId) external payable {
        dispute.fileAppeal{value: msg.value}(_tenderId, "test appeal");
    }

    function withdraw() external {
        dispute.withdraw();
    }

    receive() external payable {
        require(accept, "Refusing ETH");
    }
}
