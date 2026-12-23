import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, parseUnits } from "viem";
import { createSicClient } from "sic-escrow-mcp";
import { makeSicTools } from "../src/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const ANVIL_POSTER_KEY =
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
const ANVIL_WORKER_KEY =
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a";

type Deploy = { rpcUrl: string; usdc: `0x${string}`; escrow: `0x${string}` };

function readDeploy(): Deploy {
  const rpcUrl = process.env.SIC_RPC_URL?.trim() || "http://127.0.0.1:18545";
  const envEscrow = process.env.SIC_ESCROW_ADDRESS?.trim();
  const envUsdc = process.env.SIC_USDC_ADDRESS?.trim();
  if (envEscrow && envUsdc) {
    return { rpcUrl, escrow: getAddress(envEscrow), usdc: getAddress(envUsdc) };
  }
  const candidates = [
    process.env.SIC_BROADCAST_FILE,
    path.join(ROOT, "broadcast/DeployLocal.s.sol/31337/run-latest.json"),
    path.join(ROOT, "..", "sic/broadcast/DeployLocal.s.sol/31337/run-latest.json"),
  ].filter(Boolean) as string[];
  const file = candidates.find((c) => existsSync(c));
  if (!file) {
    throw new Error(
      "No SIC_ESCROW_ADDRESS / SIC_USDC_ADDRESS and no broadcast file. Run demo/run.sh --execute first.",
    );
  }
  const json = JSON.parse(readFileSync(file, "utf8")) as {
    transactions?: { transactionType?: string; contractName?: string; contractAddress?: string }[];
  };
  const creates = (json.transactions ?? []).filter((t) => t.transactionType === "CREATE");
  const usdc = creates.find((t) => t.contractName === "MockUSDC")?.contractAddress;
  const escrow = creates.find((t) => t.contractName === "SICEscrow")?.contractAddress;
  if (!usdc || !escrow) throw new Error(`Broadcast ${file} missing MockUSDC/SICEscrow`);
  return { rpcUrl, usdc: getAddress(usdc), escrow: getAddress(escrow) };
}

async function callTool(tools: Awaited<ReturnType<typeof makeSicTools>>, name: string, input: object) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool not found: ${name}`);
  const out = await tool.invoke(input as never);
  return typeof out === "string" ? out : JSON.stringify(out);
}

async function main() {
  const execute = process.argv.includes("--execute") || process.env.SIC_DEMO_EXECUTE === "true";

  if (!execute) {
    console.log("SIC LangChain.js demo (DRY-RUN)");
    console.log("  Reads no chain, signs nothing, sends nothing.");
    console.log("  1. sic_quote           (5 USDC -> fee 0.025, worker net 4.975)");
    console.log("  2. sic_post_task       (poster locks 5 USDC, deadline +3600s)");
    console.log("  3. sic_claim_task      (worker claims the open task)");
    console.log("  4. sic_read_task       (worker reads task -> Assigned)");
    console.log("  5. sic_submit_result   (worker submits result hash)");
    console.log("  6. sic_accept_task     (poster accepts -> worker paid 4.975 USDC)");
    console.log("  7. sic_read_task       (poster reads task -> Accepted)");
    console.log("  8. worker USDC balance delta == 4.975 USDC");
    console.log("Dry-run: set --execute to run on local Anvil.");
    return;
  }

  const { rpcUrl, usdc, escrow } = readDeploy();

  const poster = await createSicClient({ rpcUrl, escrow, usdc, privateKey: ANVIL_POSTER_KEY });
  const worker = await createSicClient({ rpcUrl, escrow, usdc, privateKey: ANVIL_WORKER_KEY });
  console.log(`SIC LangChain.js demo (EXECUTE)`);
  console.log(`  rpc    ${rpcUrl}`);
  console.log(`  escrow ${escrow}`);
  console.log(`  usdc   ${usdc}`);
  console.log(`  poster ${poster.account} (LangChain agent tools)`);
  console.log(`  worker ${worker.account} (LangChain agent tools)`);

  const posterTools = makeSicTools(poster, { allowWrites: true, maxTaskUsdc: 5 });
  const workerTools = makeSicTools(worker, { allowWrites: true, maxTaskUsdc: 5 });

  console.log("1. sic_quote (poster):", await callTool(posterTools, "sic_quote", { amountUsdc: 5 }));

  const posted = JSON.parse(
    await callTool(posterTools, "sic_post_task", {
      amountUsdc: 5,
      deadlineSeconds: 3600,
      spec: "Deliver a hash of the phrase 'hello SIC' for 5 USDC",
    }),
  );
  const taskId = Number(posted.taskId);
  console.log(`2. sic_post_task -> task ${taskId}, tx ${posted.txHash}`);

  console.log(`3. sic_claim_task ->`, await callTool(workerTools, "sic_claim_task", { taskId }));
  console.log("4. sic_read_task (worker):", await callTool(workerTools, "sic_read_task", { taskId }));
  console.log(
    `5. sic_submit_result ->`,
    await callTool(workerTools, "sic_submit_result", {
      taskId,
      result: "result: deliver a hash of the phrase 'hello SIC'",
    }),
  );

  const workerBefore = await worker.balanceOf(worker.account);
  const accepted = await callTool(posterTools, "sic_accept_task", { taskId });
  const workerAfter = await worker.balanceOf(worker.account);
  console.log(`6. sic_accept_task ->`, accepted);
  console.log(`7. sic_read_task (poster):`, await callTool(posterTools, "sic_read_task", { taskId }));
  console.log(
    `8. worker USDC ${workerBefore.toString()} -> ${workerAfter.toString()}` +
      ` (delta ${parseUnits("1", 0) * (workerAfter - workerBefore)} base units)`,
  );

  const task = await poster.readTask(BigInt(taskId));
  if (task.statusName !== "Accepted") {
    throw new Error(`expected Accepted, got ${task.statusName}`);
  }
  if (workerAfter <= workerBefore) {
    throw new Error("worker balance did not increase");
  }
  console.log("LangChain.js SIC demo passed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
