import { getWalletBalances, swapToken } from "./wallet.js";
import { log } from "../logger.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normaliseTokenList(tokens = []) {
  return tokens.map(t => ({
    mint: t.mint,
    balance: Number(t.balance || 0),
    usd: Number(t.usd || 0),
    symbol: t.symbol || t.mint?.slice(0, 8) || "UNKNOWN"
  }));
}

function toBalanceMap(tokens = []) {
  const map = new Map();
  for (const t of normaliseTokenList(tokens)) {
    map.set(t.mint, t);
  }
  return map;
}

export async function captureWalletSnapshot() {
  const balances = await getWalletBalances({});
  return {
    sol: Number(balances.sol || 0),
    tokens: normaliseTokenList(balances.tokens || [])
  };
}

export async function autoLiquidatePositionOutputs({
  reason,
  beforeSnapshot,
  allowedMints,
  targetMint = "SOL",
  minUsd = 0.10,
  maxRetries = 3,
  retryDelayMs = 3000
}) {
  if (!beforeSnapshot) {
    throw new Error("beforeSnapshot is required");
  }

  if (!Array.isArray(allowedMints) || allowedMints.length === 0) {
    log("auto_liquidate", `[${reason}] No allowed mints supplied, skipping`);
    return { skipped: true, reason: "no_allowed_mints" };
  }

  const allowedSet = new Set(
    allowedMints
      .filter(Boolean)
      .map(m => String(m).trim())
  );

  const afterRaw = await getWalletBalances({});
  const afterSnapshot = {
    sol: Number(afterRaw.sol || 0),
    tokens: normaliseTokenList(afterRaw.tokens || [])
  };

  const afterMap = toBalanceMap(afterSnapshot.tokens);

  const candidates = [];

  for (const mint of allowedSet) {
    if (!mint || mint === SOL_MINT) continue;

    const token = afterMap.get(mint);
    if (!token) {
      log("auto_liquidate", `[${reason}] Mint ${mint} not present in wallet after action`);
      continue;
    }

    const balanceNow = Number(token.balance || 0);
    const usdNow = Number(token.usd || 0);

    log(
      "auto_liquidate",
      `[${reason}] Check mint=${mint} symbol=${token.symbol} balance=${balanceNow} usd=${usdNow} minUsd=${minUsd}`
    );

    if (balanceNow > 0) {
      candidates.push({
        mint,
        symbol: token.symbol,
        balanceNow,
        usdNow
      });
    }
  }

  if (candidates.length === 0) {
    log("auto_liquidate", `[${reason}] No allowed mint balances found in wallet`);
    return { success: true, sold: [], skipped: true };
  }

  const sold = [];
  const failed = [];
  const skipped = [];

  for (const token of candidates) {
    if (token.usdNow < minUsd) {
      log(
        "auto_liquidate",
        `[${reason}] Skipping ${token.symbol} (${token.mint}) - usd=${token.usdNow} below minUsd=${minUsd}`
      );
      skipped.push({
        mint: token.mint,
        symbol: token.symbol,
        amount: token.balanceNow,
        usd: token.usdNow,
        reason: "below_min_usd"
      });
      continue;
    }

    let ok = false;
    let lastError = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        log(
          "auto_liquidate",
          `[${reason}] Selling ${token.symbol} (${token.mint}), balance=${token.balanceNow}, usd=${token.usdNow}, attempt ${attempt}/${maxRetries}`
        );

        const result = await swapToken({
          input_mint: token.mint,
          output_mint: targetMint,
          amount: token.balanceNow
        });

        sold.push({
          mint: token.mint,
          symbol: token.symbol,
          amount: token.balanceNow,
          usd: token.usdNow,
          result
        });

        ok = true;
        break;
      } catch (err) {
        lastError = err;
        log(
          "auto_liquidate",
          `[${reason}] Sell failed for ${token.symbol} (${token.mint}) on attempt ${attempt}: ${err.message}`
        );
        if (attempt < maxRetries) {
          await sleep(retryDelayMs);
        }
      }
    }

    if (!ok) {
      failed.push({
        mint: token.mint,
        symbol: token.symbol,
        amount: token.balanceNow,
        usd: token.usdNow,
        error: lastError?.message || String(lastError)
      });
    }
  }

  return {
    success: failed.length === 0,
    sold,
    failed,
    skipped
  };
}
