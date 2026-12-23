import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import type { SicClient, TaskView } from "sic-escrow-mcp";

export type SicToolOptions = {
  /** Enable write tools (post/claim/submit/accept/refund). Default false: read-only. */
  allowWrites?: boolean;
  /** Reject any single task amount above this many USDC (1 USDC = 1_000_000 base units). */
  maxTaskUsdc?: number;
};

const USDC = 1_000_000n;

export function usdcToBaseUnits(usdc: number): bigint {
  if (!Number.isFinite(usdc) || usdc <= 0) {
    throw new Error("amount must be a positive number of USDC");
  }
  return BigInt(Math.round(usdc * 1e6));
}

function serializeTask(task: TaskView) {
  return {
    id: task.id.toString(),
    poster: task.poster,
    worker: task.worker,
    amountBaseUnits: task.amount.toString(),
    deadline: task.deadline.toString(),
    status: task.statusName,
    specHash: task.specHash,
    resultHash: task.resultHash,
  };
}

const schemas = {
  taskId: z.object({ taskId: z.number().int().nonnegative() }),
  quote: z.object({ amountUsdc: z.number().positive() }),
  post: z.object({
    amountUsdc: z.number().positive(),
    deadlineSeconds: z.number().int().positive(),
    spec: z.string().min(1),
  }),
  assign: z.object({ taskId: z.number().int().nonnegative(), worker: z.string() }),
  submit: z.object({ taskId: z.number().int().nonnegative(), result: z.string().min(1) }),
  dispute: z.object({ taskId: z.number().int().nonnegative(), reason: z.string().min(1) }),
};

/**
 * Build a LangChain.js tool set bound to a SIC client.
 *
 * Read tools (quote, list, read) are always enabled. Write tools are disabled
 * unless `allowWrites` is true, and a `maxTaskUsdc` spend cap is enforced here
 * too. The SDK still refuses Base mainnet unless SIC_MAINNET=true.
 */
export function makeSicTools(
  client: SicClient,
  options: SicToolOptions = {},
): DynamicStructuredTool[] {
  const allowWrites = options.allowWrites === true;
  const maxTaskUsdc = options.maxTaskUsdc ?? 5;

  const writeGuard = (amountUsdc?: number) => {
    if (!allowWrites) {
      throw new Error(
        "Writes are disabled in this toolkit. Set allowWrites=true (SIC_ALLOW_WRITES=true) to enable post/claim/submit/accept/refund.",
      );
    }
    if (amountUsdc !== undefined && amountUsdc > maxTaskUsdc) {
      throw new Error(
        `Amount ${amountUsdc} USDC exceeds the maxTaskUsdc cap of ${maxTaskUsdc} USDC.`,
      );
    }
  };

  const tools: DynamicStructuredTool[] = [
    new DynamicStructuredTool({
      name: "sic_config",
      description:
        "Read the SIC escrow configuration: chain id, addresses, fee, caps and paused state.",
      schema: z.object({}),
      func: async () => {
        const c = await client.readConfig();
        return JSON.stringify({
          chainId: c.chainId,
          escrow: c.escrow,
          usdc: c.usdc,
          feeBps: c.feeBps,
          reviewWindow: c.reviewWindow.toString(),
          newTasksPaused: c.newTasksPaused,
          maxTaskAmount: c.maxTaskAmount.toString(),
          maxTotalEscrowed: c.maxTotalEscrowed.toString(),
          version: c.version,
        });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_balance_of",
      description: "Read the USDC balance of an address (defaults to the connected account).",
      schema: z.object({ account: z.string().optional() }),
      func: async ({ account }) => {
        const who = (account ?? client.account) as `0x${string}`;
        const bal = await client.balanceOf(who);
        return JSON.stringify({ account: who, balanceBaseUnits: bal.toString(), usdc: Number(bal) / 1e6 });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_preview_release",
      description:
        "Preview the payout for accepting/finalizing a submitted task: worker net, fee and poster refund.",
      schema: schemas.taskId,
      func: async ({ taskId }) => {
        const r = await client.previewRelease(BigInt(taskId));
        return JSON.stringify({
          workerNet: Number(r.workerNet) / 1e6,
          fee: Number(r.fee) / 1e6,
          posterRefund: Number(r.posterRefund) / 1e6,
        });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_quote",
      description:
        "Quote SIC escrow fees for a task amount. Returns fee and worker net amount in USDC.",
      schema: schemas.quote,
      func: async ({ amountUsdc }) => {
        const amount = usdcToBaseUnits(amountUsdc);
        const q = await client.quoteFee(amount);
        return JSON.stringify({
          amountUsdc,
          fee: Number(q.fee) / 1e6,
          workerNet: Number(q.workerNet) / 1e6,
        });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_list_tasks",
      description: "List all SIC escrow tasks with status, amount and parties.",
      schema: z.object({}),
      func: async () => {
        const tasks = await client.listTasks();
        return JSON.stringify(tasks.map(serializeTask));
      },
    }),
    new DynamicStructuredTool({
      name: "sic_read_task",
      description: "Read one SIC escrow task by numeric task id.",
      schema: schemas.taskId,
      func: async ({ taskId }) => {
        const task = await client.readTask(BigInt(taskId));
        return JSON.stringify(serializeTask(task));
      },
    }),
    new DynamicStructuredTool({
      name: "sic_preview_resolve",
      description:
        "Preview how a resolved dispute would split a task (workerShareBps, e.g. 5000 = 50%).",
      schema: z.object({
        taskId: z.number().int().nonnegative(),
        workerShareBps: z.number().int().min(0).max(10000),
      }),
      func: async ({ taskId, workerShareBps }) => {
        const r = await client.previewResolve(BigInt(taskId), workerShareBps);
        return JSON.stringify({
          workerNet: Number(r.workerNet) / 1e6,
          fee: Number(r.fee) / 1e6,
          posterRefund: Number(r.posterRefund) / 1e6,
          workerGross: Number(r.workerGross) / 1e6,
        });
      },
    }),
  ];

  const writeTools: DynamicStructuredTool[] = [
    new DynamicStructuredTool({
      name: "sic_post_task",
      description:
        "Post a new SIC escrow task. Locks `amountUsdc` USDC in escrow until a deadline (seconds from now).",
      schema: schemas.post,
      func: async ({ amountUsdc, deadlineSeconds, spec }) => {
        writeGuard(amountUsdc);
        const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineSeconds);
        const res = await client.postTask(usdcToBaseUnits(amountUsdc), deadline, spec);
        return JSON.stringify({ taskId: res.taskId.toString(), txHash: res.hash });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_claim_task",
      description: "Claim an open SIC task as the worker for the connected account.",
      schema: schemas.taskId,
      func: async ({ taskId }) => {
        writeGuard();
        const res = await client.claimTask(BigInt(taskId));
        return JSON.stringify({ txHash: res.hash });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_assign_worker",
      description: "Poster assigns a specific worker address to a posted task.",
      schema: schemas.assign,
      func: async ({ taskId, worker }) => {
        writeGuard();
        const res = await client.assignWorker(BigInt(taskId), worker as `0x${string}`);
        return JSON.stringify({ txHash: res.hash });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_submit_result",
      description: "Worker submits the result (text; hashed on-chain) for a claimed task.",
      schema: schemas.submit,
      func: async ({ taskId, result }) => {
        writeGuard();
        const res = await client.submitResult(BigInt(taskId), result);
        return JSON.stringify({ txHash: res.hash });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_accept_task",
      description: "Poster accepts a submitted task and releases USDC minus fee to the worker.",
      schema: schemas.taskId,
      func: async ({ taskId }) => {
        writeGuard();
        const res = await client.acceptTask(BigInt(taskId));
        return JSON.stringify({ txHash: res.hash });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_dispute_task",
      description: "Poster disputes a submitted task with a reason, opening arbiter resolution.",
      schema: schemas.dispute,
      func: async ({ taskId, reason }) => {
        writeGuard();
        const res = await client.disputeTask(BigInt(taskId), reason);
        return JSON.stringify({ txHash: res.hash });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_post_and_assign",
      description:
        "Post a new SIC escrow task and assign a worker in one call. Locks `amountUsdc` USDC in escrow.",
      schema: z.object({
        amountUsdc: z.number().positive(),
        deadlineSeconds: z.number().int().positive(),
        spec: z.string().min(1),
        worker: z.string(),
      }),
      func: async ({ amountUsdc, deadlineSeconds, spec, worker }) => {
        writeGuard(amountUsdc);
        const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineSeconds);
        const res = await client.postAndAssign(
          usdcToBaseUnits(amountUsdc),
          deadline,
          spec,
          worker as `0x${string}`,
        );
        return JSON.stringify({ taskId: res.taskId.toString(), txHash: res.hash });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_finalize_task",
      description:
        "Finalize a submitted task after the review window elapses without dispute (anyone may call).",
      schema: schemas.taskId,
      func: async ({ taskId }) => {
        writeGuard();
        const res = await client.finalizeTask(BigInt(taskId));
        return JSON.stringify({ txHash: res.hash });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_cancel_task",
      description: "Poster cancels an unclaimed/unassigned task before its deadline (refund).",
      schema: schemas.taskId,
      func: async ({ taskId }) => {
        writeGuard();
        const res = await client.cancelTask(BigInt(taskId));
        return JSON.stringify({ txHash: res.hash });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_resolve_dispute",
      description:
        "Arbiter resolves a disputed task by awarding workerShareBps to the worker (e.g. 5000 = 50%).",
      schema: z.object({
        taskId: z.number().int().nonnegative(),
        workerShareBps: z.number().int().min(0).max(10000),
      }),
      func: async ({ taskId, workerShareBps }) => {
        writeGuard();
        const res = await client.resolveDispute(BigInt(taskId), workerShareBps);
        return JSON.stringify({ txHash: res.hash });
      },
    }),
    new DynamicStructuredTool({
      name: "sic_refund_task",
      description: "Refund a task that was never claimed/assigned after its deadline.",
      schema: schemas.taskId,
      func: async ({ taskId }) => {
        writeGuard();
        const res = await client.refundTask(BigInt(taskId));
        return JSON.stringify({ txHash: res.hash });
      },
    }),
  ];

  return allowWrites ? [...tools, ...writeTools] : tools;
}

export const USDC_BASE_UNITS = USDC;
