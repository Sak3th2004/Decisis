# precedent-decisions

An [Agent Skill](https://agentskills.io) that makes coding agents check a team's recorded decisions before they implement a Jira work item or a plan. It uses the MCP tools of **Precedent**, an Atlassian Forge app that captures decisions from Confluence and Jira and guards new work against them.

With the skill loaded, the agent calls `decisions-for-work-item` or `check-proposal` first. If the plan conflicts with a binding decision, it stops, quotes the decision and the conflicting text, and proposes a compliant alternative or an exception request instead of writing the code.

## Requirements
- Precedent installed on your Atlassian site.
- External MCP access turned on by a site or org admin: Atlassian Administration > **Apps** > **Sites** > your site > **Connected apps** > Precedent > **Tools**. Enable `search-decisions`, `get-decision`, `check-proposal` and `decisions-for-work-item`.
- The Precedent app id. It is the UUID at the end of the app's `app.id` (`ari:cloud:ecosystem::app/<appId>`); your admin can find it in the app details.

The tools run with your own Atlassian permissions: you only see decisions whose sources you can open.

## 1. Connect the MCP server
Endpoint: `https://mcp.atlassian.com/forge/<appId>`

**Claude Code**
```bash
claude mcp add --transport http precedent https://mcp.atlassian.com/forge/<appId>
```
Then run `/mcp` in a session to sign in.

**Cursor** (`~/.cursor/mcp.json` or `.cursor/mcp.json`)
```json
{ "mcpServers": { "precedent": { "url": "https://mcp.atlassian.com/forge/<appId>" } } }
```

**VS Code** (`.vscode/mcp.json`)
```json
{ "servers": { "precedent": { "type": "http", "url": "https://mcp.atlassian.com/forge/<appId>" } } }
```

On first use the client opens an Atlassian OAuth consent screen. Pick the site where Precedent is installed and approve.

## 2. Add the skill
- **Claude Code**: copy this folder to `.claude/skills/precedent-decisions/` in your repository, or to `~/.claude/skills/precedent-decisions/` for all projects.
- **Clients without skill support**: paste the body of `SKILL.md` into the client's project instructions (for example `.cursor/rules/precedent-decisions.md` or `.github/copilot-instructions.md`).

## 3. Try it
Ask the agent to implement a work item, for example "Implement SHOP-14". It should call `decisions-for-work-item` before editing any file, and stop with the quoted decision if the work conflicts with one.

## License
MIT. See `LICENSE`.
