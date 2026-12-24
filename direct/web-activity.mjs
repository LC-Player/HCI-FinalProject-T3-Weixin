const ACTIVITY_PAGE = {
  view: "activity",
  limit: 100,
  maxCharsPerItem: 500,
  runLimit: 50,
};

export async function readWebActivity(t3, threadId, window) {
  const read = await t3.readThread({ ...ACTIVITY_PAGE, threadId, ...window });
  if (!read.thread) throw new Error("T3 did not return the requested thread");
  return read;
}

export function isLocalActivity(item, threadId) {
  return item?.visibility === "local" && item.sourceThreadId === threadId;
}

export async function readWebActivityItem(t3, threadId, itemId, textOffset) {
  const { items } = await readWebActivity(t3, threadId, {
    itemId, textOffset, limit: 1, runLimit: 1, maxCharsPerItem: 20_000,
  });
  const item = items?.[0];
  if (!item) return undefined;
  if (!matchesActivityItem(item, threadId, itemId)) {
    throw new Error("T3 did not return the requested local activity item");
  }
  return item;
}

function matchesActivityItem(item, threadId, itemId) {
  return item.itemId === itemId && isLocalActivity(item, threadId);
}

export async function readWebActivityText(t3, threadId, item) {
  let text = item.text ?? "";
  while (item.textTruncated) {
    item = await readTextContinuation(t3, threadId, item, text.length);
    text += item.text;
  }
  return text;
}

async function readTextContinuation(t3, threadId, item, offset) {
  if (item.nextTextOffset !== offset) {
    throw new Error("T3 returned an invalid activity text continuation");
  }
  const read = await readWebActivityItem(t3, threadId, item.itemId, offset);
  if (!read?.text) throw new Error("T3 returned an empty text continuation");
  return read;
}

// Work backward from the newest activity to the input that started this run.
export async function findWebRunAnswer(t3, threadId, message) {
  let beforePosition;
  do {
    const read = await readWebActivity(t3, threadId, { beforePosition });
    const answer = read.items?.findLast(item =>
      item.position > message.position &&
      isWebRunAnswer(item, threadId, message));
    if (answer) return readWebActivityText(t3, threadId, answer);
    beforePosition = olderBoundary(read, beforePosition, message.position);
  } while (beforePosition !== undefined);
  return "";
}

function isWebRunAnswer(item, threadId, message) {
  return isLocalActivity(item, threadId) &&
    item.type === "assistant_message" && item.runId === message.runId;
}

function olderBoundary(read, previous, floor) {
  const position = read.earlierPosition;
  if (position <= floor) return undefined;
  if (position >= previous) {
    throw new Error("T3 did not page to older activity");
  }
  return position ?? undefined;
}
