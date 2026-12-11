import { ethers } from "hardhat";

async function resolveGovernors(): Promise<string[]> {
    const fromEnv = (process.env.GOVERNORS || "").split(",").map((a: string) => a.trim()).filter(Boolean);
    if (fromEnv.length > 0) {
        if (fromEnv.length !== 3 || !fromEnv.every((a: string) => ethers.isAddress(a))) {
            throw new Error("GOVERNORS must be exactly three comma-separated addresses");
        }
        return fromEnv;
    }
    const { chainId } = await ethers.provider.getNetwork();
    if (chainId !== 31337n) {
        throw new Error("Set GOVERNORS=0xA,0xB,0xC (three distinct addresses you control) to deploy governance");
    }
    const signers = await ethers.getSigners();
    return signers.slice(0, 3).map((s: { address: string }) => s.address);
}

async function main() {
    const [deployer] = await ethers.getSigners();
    console.log("Deploying contracts with:", deployer.address);
    console.log("Balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)));

    // 1. Deploy AuditLog
    console.log("\n1. Deploying AuditLog...");
    const AuditLog = await ethers.getContractFactory("AuditLog");
    const auditLog = await AuditLog.deploy(deployer.address);
    await auditLog.waitForDeployment();
    const auditLogAddr = await auditLog.getAddress();
    console.log("   AuditLog deployed to:", auditLogAddr);

    // 2. Deploy TenderRegistry
    console.log("\n2. Deploying TenderRegistry...");
    const TenderRegistry = await ethers.getContractFactory("TenderRegistry");
    const tenderRegistry = await TenderRegistry.deploy(deployer.address);
    await tenderRegistry.waitForDeployment();
    const tenderRegistryAddr = await tenderRegistry.getAddress();
    console.log("   TenderRegistry deployed to:", tenderRegistryAddr);

    // 3. Deploy BidManager
    console.log("\n3. Deploying BidManager...");
    const BidManager = await ethers.getContractFactory("BidManager");
    const bidManager = await BidManager.deploy(tenderRegistryAddr, deployer.address);
    await bidManager.waitForDeployment();
    const bidManagerAddr = await bidManager.getAddress();
    console.log("   BidManager deployed to:", bidManagerAddr);

    // 4. Deploy GovernanceController
    // The governor set is fixed at deployment (no admin can add governors later), so the
    // three addresses must be keys someone actually holds. Pass them as
    // GOVERNORS=0xA,0xB,0xC. On a local hardhat node the first three signers are used.
    console.log("\n4. Deploying GovernanceController...");
    const governors = await resolveGovernors();
    console.log("   Governors:", governors.join(", "));
    const GovernanceController = await ethers.getContractFactory("GovernanceController");
    const governance = await GovernanceController.deploy(governors as [string, string, string]);
    await governance.waitForDeployment();
    const governanceAddr = await governance.getAddress();
    console.log("   GovernanceController deployed to:", governanceAddr);

    // 5. Deploy DisputeResolution
    console.log("\n5. Deploying DisputeResolution...");
    const DisputeResolution = await ethers.getContractFactory("DisputeResolution");
    const disputeResolution = await DisputeResolution.deploy(deployer.address, deployer.address, tenderRegistryAddr);
    await disputeResolution.waitForDeployment();
    const disputeAddr = await disputeResolution.getAddress();
    console.log("   DisputeResolution deployed to:", disputeAddr);

    // 6. Deploy PerformanceRegistry
    console.log("\n6. Deploying PerformanceRegistry...");
    const PerformanceRegistry = await ethers.getContractFactory("PerformanceRegistry");
    const performanceRegistry = await PerformanceRegistry.deploy(deployer.address);
    await performanceRegistry.waitForDeployment();
    const perfAddr = await performanceRegistry.getAddress();
    console.log("   PerformanceRegistry deployed to:", perfAddr);

    // 7. Link governance to TenderRegistry
    console.log("\n7. Linking GovernanceController...");
    await tenderRegistry.setGovernanceContract(governanceAddr);
    console.log("   GovernanceController linked to TenderRegistry");

    // 8. Link BidManager so awards can only go to a bidder who revealed a valid bid
    await tenderRegistry.setBidManager(bidManagerAddr);
    console.log("   BidManager linked to TenderRegistry");

    // Summary
    console.log("\n════════════════════════════════════════════════");
    console.log("  TenderChain Deployment Complete");
    console.log("════════════════════════════════════════════════");
    console.log("  TenderRegistry:       ", tenderRegistryAddr);
    console.log("  BidManager:           ", bidManagerAddr);
    console.log("  AuditLog:             ", auditLogAddr);
    console.log("  GovernanceController: ", governanceAddr);
    console.log("  DisputeResolution:    ", disputeAddr);
    console.log("  PerformanceRegistry:  ", perfAddr);
    console.log("════════════════════════════════════════════════");

    return {
        tenderRegistry: tenderRegistryAddr,
        bidManager: bidManagerAddr,
        auditLog: auditLogAddr,
        governance: governanceAddr,
        disputeResolution: disputeAddr,
        performanceRegistry: perfAddr,
    };
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
