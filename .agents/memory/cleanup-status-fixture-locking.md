---
name: Cleanup status fixture locking
description: Why release status fixtures must not wait for a full storage cleanup run.
---

Status-only test fixtures should lock status persistence, not the whole cleanup run.

**Why:** Cleanup holds its run lock across remote storage operations and may legitimately take minutes. A five-second fixture lock timeout then repeatedly blocks unrelated releases. An idle-in-transaction connection with a recently changing query may be working through storage objects, not abandoned.

**How to apply:** Protect the original status snapshot, temporary writes and restoration with the same lock used by the status writer. Let background cleanup work continue and record its result after the fixture releases that lock. Do not terminate database sessions or delete storage objects to unblock these tests.
