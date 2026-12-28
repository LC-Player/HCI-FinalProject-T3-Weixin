# Direct gateway

The direct gateway routes messages from the bound WeChat owner to T3 and relays T3 activity to WeChat.

```mermaid
flowchart LR
    In[Authorized WeChat updates] --> Journal[(Gateway state)]
    Journal --> Router[Command routing and recovery]
    Router --> MCP[T3 operations]
    MCP --> Router
    MCP --> Poll[Activity polling]
    Router --> Poll
    Router --> Journal
    Poll --> Journal
    Journal --> Out[Notification delivery]
    Out --> WX[WeChat]
    Out --> Journal
```

## Incoming connections

- WeChat supplies messages and a continuation cursor. The gateway records authorized messages before submitting T3 operations and advances the cursor only after it can recover every accepted message from local state.
- T3 supplies operation results and thread activity. A verified launch or send records the submission, its acceptance notice, and the thread to monitor in the same checkpoint. Activity notices follow acceptance through the same delivery queue. Exact queue status appears once for the run, either in the acceptance notice or when polling first confirms that status. Activity status and its pending notices are saved together.
- The local workspace supplies change snapshots and diffs for the selected T3 project.

## Outgoing connections

- The gateway submits T3 operations under the identity selected when it prepared the request. An operation that may have been submitted retains its original target, request identity, and recovery mode.
- WeChat notifications use the bound recipient, its context token, and a stable client identifier per text chunk. Pending chunks remain in local state until delivery is confirmed. If WeChat accepts a chunk and the confirmation or local write is lost, delivery can repeat unless WeChat deduplicates that identifier.

## Recovery

The state store serializes atomic replacements and reports failures to the caller. A failed write prevents later operations from relying on uncommitted changes. The gateway preserves older state files, including previously seen message IDs.

An intent can be resumed automatically before the gateway attempts its T3 operation. Once transmission is possible, original T3 launch and send can reuse the same request only on the original live bearer. A fresh bearer, including after a gateway restart, leaves the outcome pending for the bound owner to verify in T3. Bearers never enter the journal. The gateway reports the original request identity and any known thread target for verification.

An explicitly configured extended T3 integration checks that request lookup is available and uses that integration's durable request identity across renewed credentials. It uses request lookup and the original request identity to resolve ambiguous launches and sends. An unavailable or mismatched integration leaves the outcome pending. Requests originally submitted through stock T3 retain the stock recovery boundary.

For project registration, approval decisions, answers, and interruption, the gateway records the intended action before submitting it and avoids automatic resubmission after a possible transmission. When a sequence stops at an ambiguous operation, confirmed actions remain recorded and later actions remain unsent for the owner to review.

## T3 Web messages

The selected thread is the source of new T3 Web user messages for WeChat. The gateway starts at the thread's latest activity when the owner switches to it, including when a previously selected thread is revisited. A restart resumes the saved selection. The gateway reads the selected thread less often while idle or terminal and keeps polling active tracked threads for ordinary notices.

The pinned T3 activity API identifies the author, source, thread, order, and message identity. The gateway forwards verified local Web user messages in activity order with a source label, short message ID, and the full text exposed by T3. It saves the full message identity and progress through the activity together with the notification. Both T3 integration modes use this same activity and delivery path.

The gateway associates each forwarded message with its T3 run and relays the outcome for that run, including when the owner changes the selection before the run finishes. It uses the confirmed run outcome and the final assistant message from that run when available. A run whose outcome is no longer visible in the T3 activity API remains unresolved.
