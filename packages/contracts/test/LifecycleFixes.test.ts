import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";

describe("TenderRegistry — lifecycle fixes", function () {
    async function deployFixture() {
        const [admin, authority, authority2, contractor1, contractor2, other] = await ethers.getSigners();
        const registry = await (await ethers.getContractFactory("TenderRegistry")).deploy(admin.address);
        const AUTHORITY_ROLE = await registry.AUTHORITY_ROLE();
        await registry.grantRole(AUTHORITY_ROLE, authority.address);
        await registry.grantRole(AUTHORITY_ROLE, authority2.address);
        const bidManager = await (await ethers.getContractFactory("BidManager"))
            .deploy(await registry.getAddress(), admin.address);

        const now = await time.latest();
        const submissionDeadline = now + 86400;
        const revealDeadline = now + 172800;
        await registry.connect(authority).createTender("QmHash", submissionDeadline, revealDeadline, "QmE", 1000, 100000);
        await registry.connect(authority).publishTender(1);

        const salts = new Map<string, string>();
        const payloadHash = ethers.keccak256(ethers.toUtf8Bytes("payload"));
        async function commit(bidder: any, amount = 5000) {
            const salt = ethers.hexlify(ethers.randomBytes(32));
            salts.set(bidder.address, salt);
            const commitment = ethers.keccak256(ethers.solidityPacked(
                ["address", "uint256", "uint256", "bytes32", "bytes32"],
                [bidder.address, 1, amount, payloadHash, salt]
            ));
            await bidManager.connect(bidder).submitCommitment(1, commitment);
        }
        async function reveal(bidder: any, amount = 5000) {
            await bidManager.connect(bidder).revealBid(1, amount, payloadHash, salts.get(bidder.address)!);
        }

        return {
            registry, bidManager, admin, authority, authority2, contractor1, contractor2, other,
            submissionDeadline, revealDeadline, commit, reveal,
        };
    }

    // Tender 1 closed with contractor1 revealed and contractor2 only committed
    async function closedFixture() {
        const f = await loadFixture(deployFixture);
        await f.commit(f.contractor1);
        await f.commit(f.contractor2);
        await time.increaseTo(f.submissionDeadline);
        await f.reveal(f.contractor1);
        await f.registry.connect(f.authority).closeTender(1);
        return f;
    }

    async function evaluationFixture() {
        const f = await closedFixture();
        await time.increaseTo(f.revealDeadline + 1);
        await f.registry.connect(f.authority).startEvaluation(1);
        return f;
    }

    describe("startEvaluation timing", function () {
        it("reverts while bidders can still reveal", async function () {
            const { registry, authority, revealDeadline } = await loadFixture(closedFixture);
            await expect(registry.connect(authority).startEvaluation(1))
                .to.be.revertedWithCustomError(registry, "DeadlineNotPassed")
                .withArgs(1, revealDeadline);
        });

        it("reverts at exactly the reveal deadline", async function () {
            const { registry, authority, revealDeadline } = await loadFixture(closedFixture);
            await time.setNextBlockTimestamp(revealDeadline);
            await expect(registry.connect(authority).startEvaluation(1))
                .to.be.revertedWithCustomError(registry, "DeadlineNotPassed");
        });

        it("works once the reveal deadline has passed", async function () {
            const { registry, authority, revealDeadline } = await loadFixture(closedFixture);
            await time.increaseTo(revealDeadline + 1);
            await expect(registry.connect(authority).startEvaluation(1))
                .to.emit(registry, "TenderMovedToEvaluation").withArgs(1);
        });
    });

    describe("only the tender's own authority can move it", function () {
        it("blocks another authority from publishing, closing, evaluating, awarding and cancelling", async function () {
            const { registry, authority, authority2, submissionDeadline } = await loadFixture(deployFixture);
            await registry.connect(authority).createTender("QmHash2", submissionDeadline, submissionDeadline + 100, "QmE", 1, 1);
            await expect(registry.connect(authority2).publishTender(2))
                .to.be.revertedWithCustomError(registry, "NotTenderAuthority").withArgs(2, authority2.address);
            await expect(registry.connect(authority2).cancelTender(1, "hijack"))
                .to.be.revertedWithCustomError(registry, "NotTenderAuthority").withArgs(1, authority2.address);
            await time.increaseTo(submissionDeadline);
            await expect(registry.connect(authority2).closeTender(1))
                .to.be.revertedWithCustomError(registry, "NotTenderAuthority");
        });

        it("blocks another authority from evaluating or awarding", async function () {
            const f = await loadFixture(closedFixture);
            await time.increaseTo(f.revealDeadline + 1);
            await expect(f.registry.connect(f.authority2).startEvaluation(1))
                .to.be.revertedWithCustomError(f.registry, "NotTenderAuthority");
            await f.registry.connect(f.authority).startEvaluation(1);
            await f.registry.setBidManager(await f.bidManager.getAddress());
            await expect(f.registry.connect(f.authority2).awardTender(1, f.contractor1.address))
                .to.be.revertedWithCustomError(f.registry, "NotTenderAuthority");
        });

        it("lets a platform admin step in", async function () {
            const { registry, admin } = await loadFixture(deployFixture);
            await expect(registry.connect(admin).cancelTender(1, "admin override"))
                .to.emit(registry, "TenderCancelled").withArgs(1, "admin override");
        });
    });

    describe("awardTender checks the winner's bid", function () {
        it("reverts when no BidManager is linked", async function () {
            const { registry, authority, contractor1 } = await loadFixture(evaluationFixture);
            await expect(registry.connect(authority).awardTender(1, contractor1.address))
                .to.be.revertedWithCustomError(registry, "BidManagerNotSet");
        });

        it("reverts for a bidder who committed but never revealed", async function () {
            const { registry, bidManager, authority, contractor2 } = await loadFixture(evaluationFixture);
            await registry.setBidManager(await bidManager.getAddress());
            await expect(registry.connect(authority).awardTender(1, contractor2.address))
                .to.be.revertedWithCustomError(registry, "WinnerDidNotRevealBid")
                .withArgs(1, contractor2.address);
        });

        it("reverts for an address that never bid", async function () {
            const { registry, bidManager, authority, other } = await loadFixture(evaluationFixture);
            await registry.setBidManager(await bidManager.getAddress());
            await expect(registry.connect(authority).awardTender(1, other.address))
                .to.be.revertedWithCustomError(registry, "WinnerDidNotRevealBid");
        });

        it("awards a bidder who revealed", async function () {
            const { registry, bidManager, authority, contractor1 } = await loadFixture(evaluationFixture);
            await registry.setBidManager(await bidManager.getAddress());
            await expect(registry.connect(authority).awardTender(1, contractor1.address))
                .to.emit(registry, "TenderAwarded").withArgs(1, contractor1.address);
            expect((await registry.getTender(1)).awardedTo).to.equal(contractor1.address);
        });
    });

    describe("setBidManager", function () {
        it("rejects the zero address", async function () {
            const { registry } = await loadFixture(deployFixture);
            await expect(registry.setBidManager(ethers.ZeroAddress))
                .to.be.revertedWithCustomError(registry, "ZeroAddress");
        });

        it("is admin only", async function () {
            const { registry, bidManager, authority } = await loadFixture(deployFixture);
            await expect(registry.connect(authority).setBidManager(await bidManager.getAddress())).to.be.reverted;
        });

        it("stores the address", async function () {
            const { registry, bidManager } = await loadFixture(deployFixture);
            await registry.setBidManager(await bidManager.getAddress());
            expect(await registry.bidManager()).to.equal(await bidManager.getAddress());
        });
    });

    describe("BidManager.hasRevealed", function () {
        it("is false before reveal and true after", async function () {
            const { bidManager, contractor1, contractor2 } = await loadFixture(closedFixture);
            expect(await bidManager.hasRevealed(1, contractor1.address)).to.equal(true);
            expect(await bidManager.hasRevealed(1, contractor2.address)).to.equal(false);
        });
    });
});

describe("GovernanceController — fixed governor set", function () {
    async function deployFixture() {
        const [gov1, gov2, gov3, validator1, other] = await ethers.getSigners();
        const governance = await (await ethers.getContractFactory("GovernanceController"))
            .deploy([gov1.address, gov2.address, gov3.address]);
        return { governance, gov1, gov2, gov3, validator1, other };
    }

    it("gives no governor the admin role", async function () {
        const { governance, gov1, gov2, gov3 } = await loadFixture(deployFixture);
        const DEFAULT_ADMIN_ROLE = await governance.DEFAULT_ADMIN_ROLE();
        for (const g of [gov1, gov2, gov3]) {
            expect(await governance.hasRole(DEFAULT_ADMIN_ROLE, g.address)).to.equal(false);
        }
    });

    it("stops a single governor from adding more governors", async function () {
        const { governance, gov1, other } = await loadFixture(deployFixture);
        const GOVERNOR_ROLE = await governance.GOVERNOR_ROLE();
        await expect(governance.connect(gov1).grantRole(GOVERNOR_ROLE, other.address))
            .to.be.revertedWithCustomError(governance, "AccessControlUnauthorizedAccount");
    });

    it("rejects duplicate governors", async function () {
        const [gov1, gov2] = await ethers.getSigners();
        const F = await ethers.getContractFactory("GovernanceController");
        await expect(F.deploy([gov1.address, gov2.address, gov1.address])).to.be.revertedWith("Duplicate governor");
    });

    it("rejects a stale second ADD proposal instead of adding the validator twice", async function () {
        const { governance, gov1, gov2, gov3, validator1 } = await loadFixture(deployFixture);
        await governance.connect(gov1).createProposal(0, validator1.address);
        await governance.connect(gov2).createProposal(0, validator1.address);
        await governance.connect(gov1).vote(1, true);
        await governance.connect(gov2).vote(1, true);
        await governance.connect(gov1).vote(2, true);
        await expect(governance.connect(gov3).vote(2, true))
            .to.emit(governance, "ProposalStale").withArgs(2);
        expect((await governance.getProposal(2)).status).to.equal(2); // REJECTED
        expect(await governance.getValidators()).to.deep.equal([validator1.address]);
    });

    it("rejects a stale second REMOVE proposal", async function () {
        const { governance, gov1, gov2, gov3, validator1 } = await loadFixture(deployFixture);
        await governance.connect(gov1).createProposal(0, validator1.address);
        await governance.connect(gov1).vote(1, true);
        await governance.connect(gov2).vote(1, true);
        await governance.connect(gov1).createProposal(1, validator1.address);
        await governance.connect(gov2).createProposal(1, validator1.address);
        await governance.connect(gov1).vote(2, true);
        await governance.connect(gov2).vote(2, true);
        await governance.connect(gov1).vote(3, true);
        await expect(governance.connect(gov3).vote(3, true))
            .to.emit(governance, "ProposalStale").withArgs(3);
        expect((await governance.getProposal(3)).status).to.equal(2);
        expect(await governance.isValidator(validator1.address)).to.equal(false);
    });
});

describe("DisputeResolution — refused payouts", function () {
    async function deployFixture() {
        const [admin, treasury, panel2] = await ethers.getSigners();
        const awards = await (await ethers.getContractFactory("MockTenderAwards")).deploy();
        const dispute = await (await ethers.getContractFactory("DisputeResolution")).deploy(admin.address, treasury.address, await awards.getAddress());
        await dispute.grantRole(await dispute.PANEL_MEMBER_ROLE(), panel2.address);
        const receiver = await (await ethers.getContractFactory("RejectingReceiver")).deploy(await dispute.getAddress());
        await awards.award(7, ethers.Wallet.createRandom().address);
        await awards.addBidder(7, await receiver.getAddress());
        const bond = ethers.parseEther("0.01");
        await receiver.fileAppeal(7, { value: bond });
        return { dispute, receiver, admin, panel2, bond };
    }

    it("still resolves the appeal when the appellant refuses the refund", async function () {
        const { dispute, receiver, admin, panel2, bond } = await loadFixture(deployFixture);
        await dispute.connect(admin).voteOnAppeal(1, true);
        await expect(dispute.connect(panel2).voteOnAppeal(1, true))
            .to.emit(dispute, "PaymentDeferred").withArgs(await receiver.getAddress(), bond);
        expect((await dispute.getAppeal(1)).status).to.equal(2); // APPROVED
        expect(await dispute.hasActiveAppeal(7)).to.equal(false);
        expect(await dispute.pendingWithdrawals(await receiver.getAddress())).to.equal(bond);
    });

    it("lets the tender be appealed again after that", async function () {
        const { dispute, receiver, admin, panel2, bond } = await loadFixture(deployFixture);
        await dispute.connect(admin).voteOnAppeal(1, true);
        await dispute.connect(panel2).voteOnAppeal(1, true);
        await expect(receiver.fileAppeal(7, { value: bond })).to.emit(dispute, "AppealFiled");
    });

    it("pays out through withdraw once the appellant accepts ETH", async function () {
        const { dispute, receiver, admin, panel2, bond } = await loadFixture(deployFixture);
        await dispute.connect(admin).voteOnAppeal(1, true);
        await dispute.connect(panel2).voteOnAppeal(1, true);
        await expect(receiver.withdraw()).to.be.revertedWith("Withdraw failed");
        await receiver.setAccept(true);
        const addr = await receiver.getAddress();
        const before = await ethers.provider.getBalance(addr);
        await expect(receiver.withdraw()).to.emit(dispute, "Withdrawn").withArgs(addr, bond);
        expect(await ethers.provider.getBalance(addr)).to.equal(before + bond);
        expect(await dispute.pendingWithdrawals(addr)).to.equal(0);
    });

    it("reverts withdraw when nothing is owed", async function () {
        const { dispute, admin } = await loadFixture(deployFixture);
        await expect(dispute.connect(admin).withdraw()).to.be.revertedWith("Nothing to withdraw");
    });

    it("pays the appellant directly when it accepts ETH", async function () {
        const { dispute, receiver, admin, panel2, bond } = await loadFixture(deployFixture);
        await receiver.setAccept(true);
        await dispute.connect(admin).voteOnAppeal(1, true);
        await expect(dispute.connect(panel2).voteOnAppeal(1, true))
            .to.changeEtherBalance(receiver, bond);
        expect(await dispute.pendingWithdrawals(await receiver.getAddress())).to.equal(0);
    });
});
