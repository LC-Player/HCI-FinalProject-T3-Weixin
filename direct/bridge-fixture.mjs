import { Bridge, normalizeState } from "./bridge.mjs";
import { clone, FakeT3 } from "./t3-fixture.mjs";

export { approvalRequest, clone, setThreadActive } from "./t3-fixture.mjs";

export class FakeWorkspace {
  constructor() {
    this.changesResult = { files: [], stats: {} };
    this.diffs = {};
  }
  async snapshot() { return clone(this.changesResult.files); }
  async changes() { return clone(this.changesResult); }
  async diff(root, file) { return this.diffs[file] ?? ""; }
}

export function createBridge(overrides = {}) {
  const t3 = overrides.t3 ?? new FakeT3();
  const workspace = overrides.workspace ?? new FakeWorkspace();
  const sent = [];
  const errors = [];
  const state = overrides.state ?? normalizeState(null);
  let now = 1_000;
  const bridge = new Bridge({
    t3, workspace, state,
    save: overrides.save ?? (async () => {}),
    send: overrides.send ?? (async text => { sent.push(text); }),
    independentDelivery: overrides.independentDelivery,
    ownerId: "owner",
    log: { error: message => errors.push(message) },
    now: () => now,
  });
  return { bridge, t3, workspace, state, sent, errors,
    setNow: value => { now = value; } };
}

let inboundCounter = 100;
export function wechat(text, extra = {}) {
  return {
    from_user_id: "owner", message_type: 1, message_state: 2,
    message_id: String(++inboundCounter),
    context_token: "ctx-token", item_list: [{ type: 1, text_item: { text } }],
    ...extra,
  };
}

export function voice(text) {
  return wechat("", { item_list: [{ type: 3, voice_item: { text } }] });
}
