import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";

// Appeals are checked against the real TenderRegistry and BidManager: only a losing bidder
// on an awarded tender can appeal, and only within APPEAL_WINDOW of the award.
describe("DisputeResolution — who can appeal and when", function () {
    const BOND = ethers.parseEther("0.01");

    async function evaluationFixture() {
        const [admin, authority, contractor1, contractor2, other, treasury] = await ethers.getSigners();
        const registry = await (await ethers.getContractFactory("TenderRegistry")).deploy(admin.address);
        await registry.grantRole(await registry.AUTHORITY_ROLE(), authority.address);
        const bidManager = await (await ethers.getContractFactory("BidManager"))
            .deploy(await registry.getAddress(), admin.address);
        await registry.setBidManager(await bidManager.getAddress());
        const dispute = await (await ethers.getContractFactory("DisputeResolution"))
            .deploy(admin.address, treasury.address, await registry.getAddress());

        const now = await time.latest();
        const submissionDeadline = now + 86400;
        const revealDeadline = now + 172800;
        await registry.connect(authority).createTender("QmHash", submissionDeadline, revealDeadline, "QmE", 1000, 100000);
        await registry.connect(authority).publishTender(1);

        // contractor1 commits and reveals (the winner); contractor2 only commits (a losing bidder)
        const payloadHash = ethers.keccak256(ethers.toUtf8Bytes("payload"));
        const salt = ethers.hexlify(ethers.randomBytes(32));
        const commitFor = (addr: string, s: string) => ethers.keccak256(ethers.solidityPacked(
            ["address", "uint256", "uint256", "bytes32", "bytes32"], [addr, 1, 5000, payloadHash, s]
        ));
        await bidManager.connect(contractor1).submitCommitment(1, commitFor(contractor1.address, salt));
        await bidManager.connect(contractor2).submitCommitment(
            1, commitFor(contractor2.address, ethers.hexlify(ethers.randomBytes(32)))
        );
        await time.increaseTo(submissionDeadline);
        await bidManager.connect(contractor1).revealBid(1, 5000, payloadHash, salt);
        await registry.connect(authority).closeTender(1);
        await time.increaseTo(revealDeadline + 1);
        await registry.connect(authority).startEvaluation(1);

        return { registry, dispute, authority, contractor1, contractor2, other };
    }

    async function awardedFixture() {
        const f = await loadFixture(evaluationFixture);
        await f.registry.connect(f.authority).awardTender(1, f.contractor1.address);
        const awardedAt = await f.registry.awardedAt(1);
        return { ...f, awardedAt };
    }

    it("records who won and when in awardInfo", async function () {
        const { registry, contractor1, awardedAt } = await loadFixture(awardedFixture);
        expect(awardedAt).to.be.gt(0);
        const [winner, at] = await registry.awardInfo(1);
        expect(winner).to.equal(contractor1.address);
        expect(at).to.equal(awardedAt);
    });

    it("returns empty award info for a tender that is not awarded or does not exist", async function () {
        const { registry } = await loadFixture(evaluationFixture);
        for (const id of [1, 99]) {
            const [winner, at] = await registry.awardInfo(id);
            expect(winner).to.equal(ethers.ZeroAddress);
            expect(at).to.equal(0n);
        }
    });

    it("rejects an appeal on a tender that is still being evaluated", async function () {
        const { dispute, contractor2 } = await loadFixture(evaluationFixture);
        await expect(dispute.connect(contractor2).fileAppeal(1, "early", { value: BOND }))
            .to.be.revertedWithCustomError(dispute, "TenderNotAwarded").withArgs(1);
    });

    it("rejects an appeal on a tender that does not exist", async function () {
        const { dispute, contractor2 } = await loadFixture(awardedFixture);
        await expect(dispute.connect(contractor2).fileAppeal(99, "made up", { value: BOND }))
            .to.be.revertedWithCustomError(dispute, "TenderNotAwarded").withArgs(99);
    });

    it("rejects an appeal from the winner", async function () {
        const { dispute, contractor1 } = await loadFixture(awardedFixture);
        await expect(dispute.connect(contractor1).fileAppeal(1, "self", { value: BOND }))
            .to.be.revertedWithCustomError(dispute, "WinnerCannotAppeal").withArgs(1);
    });

    it("rejects an appeal from someone who never bid", async function () {
        const { dispute, other } = await loadFixture(awardedFixture);
        await expect(dispute.connect(other).fileAppeal(1, "outsider", { value: BOND }))
            .to.be.revertedWithCustomError(dispute, "NotABidder").withArgs(1, other.address);
    });

    it("accepts an appeal from a losing bidder", async function () {
        const { dispute, contractor2 } = await loadFixture(awardedFixture);
        await expect(dispute.connect(contractor2).fileAppeal(1, "unfair", { value: BOND }))
            .to.emit(dispute, "AppealFiled").withArgs(1, 1, contractor2.address, BOND);
    });

    it("accepts an appeal at the last second of the window", async function () {
        const { dispute, contractor2, awardedAt } = await loadFixture(awardedFixture);
        const window = await dispute.APPEAL_WINDOW();
        await time.setNextBlockTimestamp(awardedAt + window);
        await expect(dispute.connect(contractor2).fileAppeal(1, "just in time", { value: BOND }))
            .to.emit(dispute, "AppealFiled");
    });

    it("rejects an appeal once the window has closed", async function () {
        const { dispute, contractor2, awardedAt } = await loadFixture(awardedFixture);
        const window = await dispute.APPEAL_WINDOW();
        await time.setNextBlockTimestamp(awardedAt + window + 1n);
        await expect(dispute.connect(contractor2).fileAppeal(1, "too late", { value: BOND }))
            .to.be.revertedWithCustomError(dispute, "AppealWindowClosed").withArgs(1);
    });
});

describe("DisputeResolution — registry without a BidManager", function () {
    it("treats every caller as a non-bidder", async function () {
        const [admin, treasury, appellant] = await ethers.getSigners();
        const awards = await (await ethers.getContractFactory("MockTenderAwards")).deploy();
        await awards.award(1, admin.address);
        await awards.addBidder(1, appellant.address);
        await awards.setBidManager(ethers.ZeroAddress);
        const dispute = await (await ethers.getContractFactory("DisputeResolution"))
            .deploy(admin.address, treasury.address, await awards.getAddress());
        await expect(dispute.connect(appellant).fileAppeal(1, "x", { value: ethers.parseEther("0.01") }))
            .to.be.revertedWithCustomError(dispute, "NotABidder").withArgs(1, appellant.address);
    });
});
