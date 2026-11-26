# block-sync-light

Checks that our patched **ethers 6.17.0** can sync BSC blocks with EIP-7702 transactions whose authorizations have an out-of-range `yParity`. Unpatched ethers crashes on these blocks. It also explains how to roll the fix out to Payment Interface production safely.

---

## 1. Background

On 2026-11-23, `PaymentsService` stopped syncing BSC at **block 134,791,688** (`0x808c208`) with this error:

```
Error occurred while syncing the blocks
invalid value for value.authorizationList (invalid yParity ... "yParity": "0xbc" ...)
code=BAD_DATA, version=6.17.0
```

- **Transaction:** `0x06f70990edd3d274213af827f2c789647b8634787dc3e16cfe5334a4c081029b` (index 51 in the block)
- **Cause:** the transaction is EIP-7702 (type 4). One of its authorizations has `yParity = 0xbc` (188).
  - EIP-7702 only requires `yParity` to fit in a byte (0–255). An authorization with a bad signature is **skipped** during execution, and the transaction is still valid, so BSC included it in a block.
  - ethers 6.17.0 only accepts 0 or 1. It throws while formatting the block, so `provider.getBlock(n, true)` fails for the **whole block** and the sync retries it forever.
- **Upstream:** this is a known, unfixed ethers bug: [ethers #5084](https://github.com/ethers-io/ethers.js/issues/5084), the same problem on Base. go-ethereum (#36024) and viem (#5367) have already made the same fix.

### The fix

We apply a small patch to ethers 6.17.0 with [`patch-package`](https://github.com/ds300/patch-package). The patch changes only `Signature` and authorization serialization:

| Behaviour | Before | After |
| --- | --- | --- |
| Block/tx containing an authorization with `yParity` 2–255 | **throws**, sync stops | parses normally |
| That authorization | n/a | kept, with `signature.isValid() === false` |
| Raw value | n/a | `signature._yParity` (e.g. `188`) |
| `signature.yParity` / `.v` on that authorization | n/a | throws `invalid yParity; use ._yParity` |
| `yParity` ≥ 256 | throws | still throws |
| Valid signatures, all other transactions | unchanged | unchanged |

The rebuilt transaction gives exactly the on-chain hash, so nothing about the data is changed or invented. The patch only touches these 8 files in `node_modules/ethers`:

```
lib.commonjs/crypto/signature.js            lib.esm/crypto/signature.js
lib.commonjs/crypto/signature.d.ts          lib.esm/crypto/signature.d.ts
lib.commonjs/transaction/transaction.js     lib.esm/transaction/transaction.js
src.ts/crypto/signature.ts                  src.ts/transaction/transaction.ts
```

---

## 2. What's in this repo

```
block-sync-light/
├── patches/
│   └── ethers+6.17.0.patch    # the fix, applied automatically on npm install
├── sync-range-check.mjs       # syncs blocks around 134791688 and reports pass/fail
├── package.json               # ethers pinned to 6.17.0 + postinstall: patch-package
└── README.md
```

`package.json` must contain:

```json
{
  "type": "module",
  "scripts": { "postinstall": "patch-package" },
  "dependencies": {
    "ethers": "6.17.0",
    "patch-package": "^8.0.0"
  }
}
```

> `ethers` must be pinned to exactly **6.17.0** (no `^` or `~`). The patch only applies to that version.

---

## 3. Check it here (safe, no production impact)

**Requirements:** Node.js 18+ and a BSC RPC URL. The RPC must still have block 134,791,688, so use an archive node or one that isn't pruned that far back.

### 3.1 Install

```powershell
npm install
```

Look for this line in the output, which shows the patch was applied:

```
patch-package 8.x.x
Applying patches...
ethers@6.17.0 ✔
```

### 3.2 Confirm the patch is active

```powershell
node -e "import('ethers').then(({Signature})=>{const s=Signature.from({r:'0x'+'11'.repeat(32),s:'0x'+'22'.repeat(32),yParity:188});console.log('patched:',s._yParity===188,'valid:',s.isValid())})"
```

Expected output: `patched: true valid: false`

### 3.3 Sync the block range

PowerShell:

```powershell
$env:BSC_RPC_URL = "https://your-bsc-rpc-url"
node sync-range-check.mjs
```

bash / Git Bash:

```bash
BSC_RPC_URL="https://your-bsc-rpc-url" node sync-range-check.mjs
```

Options (environment variables):

| Variable | Default | Meaning |
| --- | --- | --- |
| `BSC_RPC_URL` | `https://bsc-dataseed.bnbchain.org` | RPC endpoint |
| `TARGET_BLOCK` | `134791688` | block to centre the range on |
| `RANGE` | `5` | number of blocks on each side of the target |
| `RETRIES` | `3` | retries per block for network/RPC errors |

Expected output (shortened):

```
ethers 6.17.0 (PATCHED)
Range  134791683 .. 134791693 (11 blocks)

OK    134791688  txs= ...  type4=...  <- target
        invalid authorization kept: tx 0x06f70990... auth[0] yParity=188
...
getTransaction(0x06f70990...): OK (1 authorization)

RESULT: PASS - every block in the range synced, including 134791688.
```

Exit codes: `0` = pass, `1` = ethers failed to parse a block (the bug), `2` = RPC/setup problem. An exit code of `2` is about connectivity, not the fix: re-run the script or try another RPC.

### 3.4 (Optional) Reproduce the original bug

To see the failure for comparison, run the same script against **unpatched** ethers in a separate folder:

```powershell
mkdir ..\block-sync-stock; cd ..\block-sync-stock
npm init -y; npm install ethers@6.17.0
Copy-Item ..\block-sync-light\sync-range-check.mjs .
$env:BSC_RPC_URL = "https://your-bsc-rpc-url"
node sync-range-check.mjs
```

Expected: `ethers 6.17.0 (NOT patched)`, `FAIL 134791688 ... invalid yParity`, then `RESULT: FAIL`.

> **Windows PowerShell 5.1** doesn't support `&&`, so run commands one at a time or separate them with `;`.

---

## 4. Rolling out to Payment Interface production

Do this in order and don't skip stages. Each stage has a pass condition.

### Stage 0: Prerequisites

- [ ] Section 3 passes with the RPC that production uses, or one equivalent to it.
- [ ] Payment Interface's `package-lock.json` resolves ethers to exactly `6.17.0`:
  ```powershell
  npm ls ethers
  ```
  Every line must show `ethers@6.17.0`. If another package pulls in a different ethers version, that copy is **not** patched.

### Stage 1: Add the patch to Payment Interface (on a branch)

1. Copy `patches/ethers+6.17.0.patch` from this repo into `Payment Interface/patches/`.
2. In `Payment Interface/package.json`:
   ```json
   "dependencies": {
     "ethers": "6.17.0",
     "patch-package": "^8.0.0"
   },
   "scripts": {
     "postinstall": "patch-package"
   }
   ```
   - If a `postinstall` script already exists, chain it: `"postinstall": "patch-package && <existing command>"`.
   - Put `patch-package` in **`dependencies`**, not `devDependencies`. Production installs (`npm ci --omit=dev`) still run `postinstall`, and it needs `patch-package` to be installed.
3. Run `npm install`, confirm `ethers@6.17.0 ✔`, then commit `patches/`, `package.json` and `package-lock.json`.

### Stage 2: Check the build pipeline

`patch-package` runs during `npm install` / `npm ci`. Check:

- [ ] **Docker:** copy `patches/` into the image **before** the install step:
  ```dockerfile
  COPY package.json package-lock.json ./
  COPY patches ./patches
  RUN npm ci --omit=dev
  ```
- [ ] **CI:** no `--ignore-scripts` flag. With it, `postinstall` never runs and the patch is silently skipped.
- [ ] The build log shows `ethers@6.17.0 ✔`.
- [ ] Add a post-install guard so a build fails loudly if the patch didn't apply. For example, add this step after install in CI or the Dockerfile:
  ```bash
  node -e "const {Signature}=require('ethers');const s=Signature.from({r:'0x'+'11'.repeat(32),s:'0x'+'22'.repeat(32),yParity:188});if(s._yParity!==188||s.isValid()){process.exit(1)}console.log('ethers patch OK')"
  ```

### Stage 3: Staging

1. Deploy the branch to staging.
2. Run the Section 3.2 check inside the staging container.
3. Point the staging `PaymentsService` at BSC from **before** block 134,791,688, for example from 134,791,600, and let it sync past that block.
4. **Pass if:** no `Error occurred while syncing the blocks` errors, the sync moves past 134,791,688, and payment detection/processing looks normal for that range.

### Stage 4: Production

1. Deploy in a low-traffic window, with someone watching the logs.
2. Run the Section 3.2 check in one production container after the deploy.
3. Watch `PaymentsService` logs for **30–60 minutes**:
   - the stuck block (134,791,688) syncs, and the sync catches up to the chain head
   - no new `invalid value for value.authorizationList` errors
   - no new errors of any other kind
4. **Pass if** the sync reaches the head and stays there.

### Rollback

The patch only changes how ethers **reads** data. It doesn't write anything and doesn't change our database schema, so rolling back is safe:

1. Revert the commit: `patches/` + `package.json` + `package-lock.json`.
2. Redeploy. The sync will stop at block 134,791,688 again, as it did before the fix.

---

## 5. Alternative for production: code-only workaround (no dependency change)

If changing dependencies in production isn't allowed right now, the same problem can be avoided in application code. Use this provider in place of `JsonRpcProvider` in `PaymentsService`. It removes authorizations whose `yParity` can never be valid before ethers formats the block:

```ts
import { JsonRpcProvider, Network } from "ethers";

function cleanAuthList(tx: any) {
  if (tx && typeof tx === "object" && Array.isArray(tx.authorizationList)) {
    tx.authorizationList = tx.authorizationList.filter((a: any) => {
      try {
        const y = BigInt(a.yParity ?? a.v);
        return y === 0n || y === 1n || y === 27n || y === 28n;
      } catch { return false; }
    });
  }
  return tx;
}

export class SafeJsonRpcProvider extends JsonRpcProvider {
  _wrapBlock(value: any, network: Network) {
    if (Array.isArray(value?.transactions)) value.transactions.forEach(cleanAuthList);
    return super._wrapBlock(value, network);
  }
  _wrapTransactionResponse(tx: any, network: Network) {
    return super._wrapTransactionResponse(cleanAuthList(tx), network);
  }
}
```

Trade-offs compared with the patch:

| | Patch (Section 4) | Code workaround |
| --- | --- | --- |
| Changes dependencies | yes (`patch-package`) | no |
| Keeps the invalid authorization | yes (`isValid() === false`) | no, it's removed |
| Re-serialized tx hash matches chain | yes | no, for affected txs only |
| Relies on ethers internals | no | yes (`_wrapBlock`, `_wrapTransactionResponse`) |

For a payments indexer, which only reads hashes, senders, recipients, values and logs, both options work. The two can also be used together.

---

## 6. When to remove this

When an ethers release includes the fix (follow [ethers #5084](https://github.com/ethers-io/ethers.js/issues/5084)):

1. Upgrade `ethers` to that version.
2. Delete `patches/ethers+6.17.0.patch`, and the `postinstall` script if nothing else uses it.
3. Remove `SafeJsonRpcProvider` if it was used.
4. Re-run Section 3 against the new version and confirm `RESULT: PASS`.

If you upgrade ethers **without** an upstream fix, the patch won't apply: `patch-package` prints an error and the Stage 2 guard fails the build. The patch then needs regenerating for the new version.

---

## 7. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `Cannot find package 'ethers'` | Run `npm install` in this folder first. |
| Script prints `NOT patched` | `patches/` missing, `postinstall` not set, or install ran with `--ignore-scripts`. Run `npx patch-package`. |
| `patch-package` says the patch failed | Installed ethers isn't exactly 6.17.0. Pin it and reinstall. |
| `block not found` | RPC is pruned; use an archive node. |
| `RESULT: INCOMPLETE` / exit code 2 | RPC timeouts or rate limits. Re-run, lower `RANGE`, or use another RPC. |
| `&&` is not a valid statement separator | Windows PowerShell 5.1: run commands separately or use `;`. |
