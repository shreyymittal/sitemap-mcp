# Vendored scripts from AI Connect

The files in this folder are copied unmodified from the AI Connect repository by TensorPass,
https://github.com/tensorpass/aiconnect, commit `bb5ab44d307a`, folder `integrations/claude-code/skills/`:

| Folder here | Source |
| --- | --- |
| `aiconnect-mcp-tools/scripts/` | `aiconnect-mcp-tools/scripts/` (`mcp-check.mjs`, `mcpClient.mjs`) |
| `aiconnect-hardening/scripts/` | `aiconnect-hardening/scripts/` (the pen test) |
| `aiconnect-hardening/templates/` | `aiconnect-hardening/templates/` |

They are licensed under the Apache License 2.0 (see `../LICENSE`), Copyright TensorPass. They are used only by
`npm run check`, which runs them against this server on the demo site. Nothing in `src/` imports them.
