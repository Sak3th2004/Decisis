# Precedent

Decision memory and drift guard for Jira and Confluence, built on Atlassian Forge.

Precedent captures the decisions a team already writes (Confluence decision items, DACI pages, `DECISION:` comments), checks new Jira work against them with quoted evidence, records approved exceptions as precedent, and serves the same memory to Rovo and to MCP clients. Everything runs on Atlassian: Forge SQL, KVS and Forge LLMs, with no external services.

## Development

```bash
npm ci
npm run typecheck && npm run lint && npm test
npm run build            # Custom UI (static/register)
forge lint
forge deploy -e development
```

Requires Node 22+ and the Forge CLI.

## License

MIT
