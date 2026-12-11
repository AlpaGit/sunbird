# Fork AlpaGit/sunbird (Sunbird + Discord Phoenix MCP cle en main)

Ce fork public de [`sunbird-tools/sunbird`](https://github.com/sunbird-tools/sunbird) suit une organisation a deux branches pour rester facile a maintenir a jour :

- **`main`** : miroir propre de `upstream/main` (ne pas committer directement dessus).
- **`alpa`** : branche perso qui ajoute un setup cle en main dans `alpa/` avec le serveur MCP universel [`AlpaGit/discord-phoenix-mcp`](https://github.com/AlpaGit/discord-phoenix-mcp).

## Setup cle en main (Sunbird + MCP Discord pour tous les agents IA)

```powershell
.\alpa\build-and-deploy.ps1
```

Ce script fait tout en une commande :
1. Compile `phoenix-alpa.dll` + `sunbird-alpa.exe` a partir du dernier code de ce fork.
2. Installe le plugin `alpa/plugins/sunbird-discord-mcp.js` dans Sunbird.
3. Configure automatiquement [`discord-phoenix-mcp`](https://github.com/AlpaGit/discord-phoenix-mcp) dans tous les clients IA detectes (**Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, Cursor, VS Code**), tout en gardant la compatibilite native `a1pa` (port `47621`).
4. Met a jour les raccourcis **Sunbird** (Bureau + Menu Demarrer) vers `%LOCALAPPDATA%\Discord` (qui suit automatiquement les futures mises a jour Phoenix Nitro) et relance Discord.

*(Ajoutez `-SkipMcp` pour deployer uniquement Sunbird sans toucher aux configs MCP.)*

## Synchroniser avec upstream

```powershell
# Fast-forward `main` depuis `upstream/main` + rebase `alpa` (et push avec -Push)
.\alpa\sync-upstream.ps1 -Push

# Ou avec un merge classique
.\alpa\sync-upstream.ps1 -Merge -Push
```

## Installer uniquement le serveur MCP (sans recompiler Sunbird)

Si vous utilisez deja Sunbird officiel, lancez simplement :

```bash
npx -y github:AlpaGit/discord-phoenix-mcp --install
```
