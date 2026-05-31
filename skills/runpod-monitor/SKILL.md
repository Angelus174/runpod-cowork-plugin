---
name: runpod-monitor
description: >
  Use this skill when the user asks about RunPod costs or spend: "how much am I spending",
  "check my RunPod bill", "what's my credit balance", "RunPod spend breakdown",
  "cost per hour", "how much have I spent on pods vs serverless".
---

# RunPod Spend Monitoring

## Available tool (via MCP)

- `get_spend` — retourne :
  - `currentSpendPerHr` : coût total actuel en $/hr
  - `creditBalance` : solde crédit disponible
  - `spendDetails.podsBill.currentSpend` : dépenses pods
  - `spendDetails.serverlessBill.currentSpend` : dépenses serverless
  - `spendDetails.storageBill.currentSpend` : dépenses stockage

## Réponse attendue

Présenter un résumé clair :
```
💰 Solde crédits  : $XX.XX
⚡ Coût actuel    : $X.XX/hr

Répartition :
  Pods          $X.XX
  Serverless    $X.XX
  Stockage      $X.XX
```

Si le solde est bas (< 5$), alerter l'utilisateur proactivement.
Si `currentSpendPerHr > 2`, signaler les pods actifs coûteux avec `list_pods`.
