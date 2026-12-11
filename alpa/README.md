# Fork AlpaGit/sunbird (Sunbird + Discord Phoenix MCP cle en main)

Ce fork public de [`sunbird-tools/sunbird`](https://github.com/sunbird-tools/sunbird) fournit des **releases Windows precompilees** pretes a l'emploi avec le serveur MCP universel [`AlpaGit/discord-phoenix-mcp`](https://github.com/AlpaGit/discord-phoenix-mcp) (32 tools).

## Installation rapide Windows (sans Rust, sans compilation)

### En 1 commande PowerShell
```powershell
irm https://github.com/AlpaGit/sunbird/releases/latest/download/install-sunbird-mcp.ps1 | iex
```

### Ou via le ZIP (double-clic)
1. Telechargez **`sunbird-alpa-windows-x86_64.zip`** dans les [Releases](https://github.com/AlpaGit/sunbird/releases/latest).
2. Decompressez-le et double-cliquez sur **`install.bat`**.

L'installeur telecharge `sunbird-alpa.exe` + `phoenix-alpa.dll`, deploie `sunbird-discord-mcp.js`, configure automatiquement les **32 tools MCP** dans tous vos clients IA detectes (**Claude Code, Claude Desktop, Codex, Antigravity, Gemini CLI, Cursor, VS Code** + compatibilite `a1pa`), cree les raccourcis **Sunbird**, et lance Discord Phoenix officiel.

---

## Maintenance du fork (pour dev / mainteneur)

Organisation a deux branches :
- **`main`** : miroir propre de `upstream/main` (ne pas committer directement dessus).
- **`alpa`** : scripts d'installation, plugin MCP et pipeline de release dans `alpa/`.

### 1. Synchroniser avec upstream
```powershell
.\alpa\sync-upstream.ps1 -Push
```

### 2. Compiler & tester en local (`dev-fast`)
```powershell
.\alpa\build-and-deploy.ps1
```

### 3. Publier une nouvelle GitHub Release (`--release` + `.zip` + `SHA256SUMS.txt`)
```powershell
.\alpa\publish-release.ps1
```
