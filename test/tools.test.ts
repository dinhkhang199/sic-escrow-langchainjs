import assert from "node:assert/strict";
import test from "node:test";
import { makeSicTools } from "../src/index.ts";

type Call = { name: string; args: unknown };

function fakeClient() {
  const calls: Call[] = [];
  const record =
    (name: string, ret: unknown) =>
    async (...args: unknown[]) => {
      calls.push({ name, args });
      return ret;
    };
  const client = {
    account: "0x0000000000000000000000000000000000000001",
    chainId: 31337,
    escrow: "0x0000000000000000000000000000000000000002",
    usdc: "0x0000000000000000000000000000000000000003",
    readConfig: record("readConfig", {
      chainId: 31337,
      escrow: "0x0",
      usdc: "0x0",
      feeRecipient: "0x0",
      arbiter: "0x0",
      feeBps: 50,
      maxFeeBps: 500,
      reviewWindow: 0n,
      newTasksPaused: false,
      nextTaskId: 1n,
      totalEscrowed: 0n,
      version: "test",
      maxTaskAmount: 100000000n,
      maxTotalEscrowed: 1000000000n,
      mainnetEnabled: false,
    }),
    listTasks: record("listTasks", []),
    readTask: record("readTask", {
      id: 1n,
      poster: "0x0",
      worker: "0x0",
      amount: 5000000n,
      deadline: 0n,
      postedAt: 0n,
      submittedAt: 0n,
      feeBpsSnapshot: 50,
      status: 1,
      statusName: "Assigned",
      specHash: "0x0",
      resultHash: "0x0",
      disputeReasonHash: "0x0",
    }),
    balanceOf: record("balanceOf", 123n),
    quoteFee: record("quoteFee", { fee: 25000n, workerNet: 4975000n }),
    previewRelease: record("previewRelease", { workerNet: 4975000n, fee: 25000n, posterRefund: 0n }),
    previewResolve: record("previewResolve", { workerNet: 0n, fee: 0n, posterRefund: 0n, workerGross: 0n }),
    postTask: record("postTask", { taskId: 7n, hash: "0xabc" }),
    postAndAssign: record("postAndAssign", { taskId: 8n, hash: "0xabd" }),
    claimTask: record("claimTask", { hash: "0x1" }),
    assignWorker: record("assignWorker", { hash: "0x2" }),
    submitResult: record("submitResult", { hash: "0x3" }),
    acceptTask: record("acceptTask", { hash: "0x4" }),
    disputeTask: record("disputeTask", { hash: "0x5" }),
    resolveDispute: record("resolveDispute", { hash: "0x6" }),
    refundTask: record("refundTask", { hash: "0x7" }),
    cancelTask: record("cancelTask", { hash: "0x8" }),
    finalizeTask: record("finalizeTask", { hash: "0x9" }),
  };
  return { client, calls };
}

test("read-only by default: write tools are not registered", () => {
  const { client } = fakeClient();
  const tools = makeSicTools(client as never);
  const names = tools.map((t) => t.name);
  assert.ok(names.includes("sic_quote"));
  assert.ok(names.includes("sic_list_tasks"));
  assert.ok(names.includes("sic_read_task"));
  assert.ok(names.includes("sic_config"));
  assert.ok(!names.includes("sic_post_task"));
  assert.ok(!names.includes("sic_accept_task"));
  assert.ok(!names.includes("sic_refund_task"));
});

test("writes enabled: all write tools are registered", () => {
  const { client } = fakeClient();
  const names = makeSicTools(client as never, { allowWrites: true }).map((t) => t.name);
  for (const n of [
    "sic_post_task",
    "sic_post_and_assign",
    "sic_claim_task",
    "sic_assign_worker",
    "sic_submit_result",
    "sic_accept_task",
    "sic_dispute_task",
    "sic_resolve_dispute",
    "sic_refund_task",
    "sic_cancel_task",
    "sic_finalize_task",
  ]) {
    assert.ok(names.includes(n), `missing ${n}`);
  }
});

test("maxTaskUsdc cap rejects an over-cap post before calling the client", async () => {
  const { client, calls } = fakeClient();
  const tools = makeSicTools(client as never, { allowWrites: true, maxTaskUsdc: 5 });
  const post = tools.find((t) => t.name === "sic_post_task")!;
  await assert.rejects(
    () => post.invoke({ amountUsdc: 10, deadlineSeconds: 3600, spec: "x" }),
    /exceeds the maxTaskUsdc cap/,
  );
  assert.equal(calls.filter((c) => c.name === "postTask").length, 0);
});

test("with writes enabled a post passes base units to the client", async () => {
  const { client, calls } = fakeClient();
  const tools = makeSicTools(client as never, { allowWrites: true, maxTaskUsdc: 5 });
  const post = tools.find((t) => t.name === "sic_post_task")!;
  const out = await post.invoke({ amountUsdc: 5, deadlineSeconds: 3600, spec: "deliver" });
  const parsed = JSON.parse(String(out));
  assert.equal(parsed.taskId, "7");
  const call = calls.find((c) => c.name === "postTask")!;
  assert.equal(call.args[0], 5000000n);
});

test("sic_quote returns USDC numbers", async () => {
  const { client } = fakeClient();
  const tools = makeSicTools(client as never);
  const quote = tools.find((t) => t.name === "sic_quote")!;
  const out = JSON.parse(String(await quote.invoke({ amountUsdc: 5 })));
  assert.equal(out.fee, 0.025);
  assert.equal(out.workerNet, 4.975);
});
