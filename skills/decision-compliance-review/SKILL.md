---
name: decision-compliance-review
description: Review a proposal, plan, or Jira work item against the team's recorded decisions. Use when someone asks whether work is allowed, consistent with past decisions, or needs sign-off, or before starting implementation of a work item.
allowed-tools: search-decisions check-proposal get-decision decisions-for-work-item
---

# Decision compliance review

Use this playbook to tell a user, clearly and with evidence, whether their work respects the decisions their team has already made.

## Steps
1. **Identify the subject.**
   - If the user gives a Jira work item key, call `decisions-for-work-item` with `issueKey`.
   - Otherwise call `check-proposal` with the user's proposal text (include project key if known).
   - If the user names a topic rather than a plan ("what did we decide about caching?"), call `search-decisions` with that topic, then continue from step 2 with the returned decisions.
2. **Inspect findings.** For each finding with verdict `CONFLICT`, call `get-decision` to read the full record (rationale, status, exceptions, successor).
3. **Respect status.**
   - `ACCEPTED` decisions are binding.
   - `PROPOSED` decisions are context only — say they are not yet binding.
   - `SUPERSEDED` decisions are historical — name the successor decision instead.
4. **Check precedent.** If the decision has `exceptions`, summarise them (who, when, why). Prior exceptions are not automatic permission, but they show how the team has handled similar cases.
5. **Answer with this structure** (≤ 200 words):
   - **Verdict**: Clear / Related decisions / Conflicts with DEC-n
   - **Evidence**: the decision quote and the proposal quote, verbatim
   - **Why the decision exists**: rationale quote, or "No rationale recorded"
   - **Options**: proceed in a compliant way, request an exception from the owner, or propose superseding the decision
   - **Who to ask**: the owner (and team, if provided)

## Rules
- Only cite decision ids returned by the tools. Never invent ids, owners, quotes or exceptions.
- If tools return `notes` (partial data, budget limits, hidden decisions), mention the limitation in one sentence.
- If `verified` is false, call it a *possible* conflict.
- If nothing is found, say so and suggest recording the decision if one was made.
- Do not instruct users to bypass a decision; present options neutrally.
