const THREAD_MUTATIONS = new Set(["launch", "send"]);

const invoke = {
  launch: (t3, args, identity) => t3.launchThread(args, identity),
  send: (t3, args, identity) => t3.sendThread(args, identity),
  register: (t3, args) => t3.addProject(args.root, args.title),
  answer: (t3, args) =>
    t3.pendingRespond(args.threadId, args.requestId, args.answers),
  approval: (t3, args) => t3.respondApproval(args),
  interrupt: (t3, args) => t3.interruptThread(args),
};

export class RecoveryPending extends Error {}

export class Recovery {
  constructor(t3, save) {
    this.t3 = t3;
    this.save = save;
  }

  async submit(intent, plan) {
    intent.plan = { ...plan, index: 0, step: null };
    await this.save();
    return await this.resume(intent);
  }

  async resume(intent) {
    const plan = intent.plan;
    while (plan.index < plan.operations.length) {
      await this.advance(plan);
    }
    return plan.result;
  }

  async advance(plan) {
    const operation = plan.operations[plan.index];
    const outcome = plan.step
      ? await this.recover(operation, plan.step)
      : await this.start(plan, operation);
    plan.result = outcome ?? null;
    plan.index++;
    plan.step = null;
    await this.save();
  }

  async start(plan, operation) {
    const identity = await this.prepare(operation.kind);
    plan.step = { identity };
    await this.save();
    return await this.call(operation, identity);
  }

  async prepare(kind) {
    if (!THREAD_MUTATIONS.has(kind)) return { mode: "manual" };
    return await this.t3.prepareMutation?.() ?? { mode: "stock", scope: "" };
  }

  async call(operation, identity) {
    try {
      const result = await invoke[operation.kind](
        this.t3, operation.args, identity,
      );
      return this.validate(operation, result);
    } catch (error) {
      throw new RecoveryPending(error.message);
    }
  }

  async recover(operation, { identity }) {
    switch (identity.mode) {
      case "extended":
        return await this.lookup(operation, identity);
      case "stock":
        return await this.replayStock(operation, identity);
      default:
        throw new RecoveryPending("Operation requires verification in T3");
    }
  }

  async replayStock(operation, identity) {
    if (!this.t3.canReplayMutation?.(identity)) {
      throw new RecoveryPending("Original T3 bearer is no longer available");
    }
    return await this.call(operation, identity);
  }

  async lookup(operation, identity) {
    const { kind, args } = operation;
    let result;
    try {
      result = await this.t3.lookupMutation(kind, args.clientRequestId, identity);
    } catch (error) {
      throw new RecoveryPending(error.message);
    }
    switch (result.status) {
      case "accepted":
        return this.validate(operation, result);
      case "rejected":
        return { rejected: true };
      case "not_found":
        return await this.call(operation, identity);
      default:
        throw new RecoveryPending("T3 request is pending");
    }
  }

  validate({ kind, args }, result) {
    if (kind === "launch" && !result?.threadId) {
      throw new RecoveryPending("Missing T3 thread identifier");
    }
    if (kind === "send") this.validateSend(args, result);
    return result;
  }

  validateSend(args, result) {
    if (!result?.messageId && !result?.runId && !result?.threadId) {
      throw new RecoveryPending("Missing T3 send result");
    }
    if (result.threadId && result.threadId !== args.threadId) {
      throw new RecoveryPending("T3 returned a different thread");
    }
  }
}
