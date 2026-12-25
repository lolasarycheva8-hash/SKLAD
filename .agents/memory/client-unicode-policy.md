---
name: Client Unicode policy
description: Why new invisible characters are rejected rather than silently canonicalized.
---

Use a bounded, explicit rejection policy for additional client-name controls; do not expand the older removal policy to all format characters or combining marks.

**Why:** Bidi controls and variation selectors can carry meaning. Silently deleting them would equate legitimate distinct renderings without user approval; historical visual similarity also does not prove shared customer identity.

**How to apply:** Keep the rejection list documented with per-range reasons, preserve meaningful Unicode outside it, and block schema rollout for historical violations until names are explicitly reviewed. Never auto-merge clients or rewrite their links to satisfy the restriction.
