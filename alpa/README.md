# Fork AlpaGit/sunbird (Sunbird + Discord Phoenix MCP cle en main)

Ce fork public de [`sunbird-tools/sunbird`](https://github.com/sunbird-tools/sunbird) fournit des **releases Windows precompilees** pretes a l'emploi avec le serveur MCP universel [`AlpaGit/discord-phoenix-mcp`](https://github.com/AlpaGit/discord-phoenix-mcp) (32 tools) et un **launcher transparent auto-update**.

## Installation rapide Windows (sans Rust, sans compilation)

### En 1 commande PowerShell
```powershell
irm https://github.com/AlpaGit/sunbird/releases/latest/download/install-sunbird-mcp.ps1 | iex
```

### Ou via le ZIP (double-clic)
1. Telechargez **`sunbird-alpa-windows-x86_64.zip`** dans les [Releases](https://github.com/AlpaGit/sunbird/releases/latest).
2. Decompressez-le et double-cliquez sur **`install.bat`**.

Le raccourci **Sunbird** installe utilise `launch-sunbird-alpa.ps1` (sans fenetre console) :
- Verifie automatiquement s'il existe une nouvelle release sur `AlpaGit/sunbird` (verif SHA-256) avant de demarrer Discord.
- Demarre automatiquement le Hub MCP (`127.0.0.1:47622`) s'il est installe.
- Detecte toujours automatiquement la derniere build `phoenix-2.0.xxxxx` de Discord (transparent apres une mise a jour Discord).

---

## Automatisation & Maintenance du fork (pour dev / mainteneur)

Organisation a deux branches :
- **`main`** : miroir propre de `upstream/main` (ne pas committer directement dessus).
- **`alpa`** : scripts d'installation, launcher auto-update, synchro horaire et plugin MCP dans `alpa/`.

### Synchro horaire automatique (Windows Task Scheduler)
- `.\alpa\auto-sync.ps1` : verifie `upstream/main` toutes les heures, synchronise `main` + `alpa`, recompile `--release` et publie une nouvelle GitHub Release quand du code desktop / une nouvelle version sort, et met en attente la MAJ locale dans `%LOCALAPPDATA%\Sunbird\pending\` sans jamais couper Discord en cours d'appel.
- Logs : `%LOCALAPPDATA%\Sunbird\auto-sync.log` et `%LOCALAPPDATA%\Sunbird\launcher.log`.

### Commandes manuelles
```powershell
# 1. Synchroniser avec upstream
.\alpa\sync-upstream.ps1 -Push

# 2. Compiler & deployer en local (dev-fast)
.\alpa\build-and-deploy.ps1

# 3. Publier une nouvelle GitHub Release (--release + .zip + SHA256SUMS.txt)
.\alpa\publish-release.ps1
```
