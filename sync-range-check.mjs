// Syncs a small range of BSC blocks around the block that broke the
// PaymentsService sync (134791688) and checks that every block parses.
//
// Run from the chainpay folder (so it uses chainpay's patched ethers):
//   node sync-range-check.mjs
//
// Options (environment variables):
//   BSC_RPC_URL   RPC endpoint            (default: https://bsc-dataseed.bnbchain.org)
//   TARGET_BLOCK  block to centre on      (default: 134791688)
//   RANGE         blocks either side      (default: 5)
//   RETRIES       RPC retries per block   (default: 3)
//
// Exit code 0 = every block synced, 1 = a block failed to parse, 2 = setup/RPC problem.

import { JsonRpcProvider, Signature, version } from "ethers";

const RPC = process.env.BSC_RPC_URL || "https://bsc-dataseed.bnbchain.org";
const TARGET = Number(process.env.TARGET_BLOCK || 134791688);
const RANGE = Number(process.env.RANGE || 5);
const RETRIES = Number(process.env.RETRIES || 3);
const KNOWN_TX = "0x06f70990edd3d274213af827f2c789647b8634787dc3e16cfe5334a4c081029b";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Is the patched ethers in use?
function isPatched() {
    try {
        const s = Signature.from({ r: "0x" + "11".repeat(32), s: "0x" + "22".repeat(32), yParity: 188 });
        return s._yParity === 188 && s.isValid() === false;
    } catch { return false; }
}

// Errors that mean "ethers could not parse the data" (the bug), as opposed
// to network or RPC problems, which are retried.
function isParseError(e) {
    return e && (e.code === "BAD_DATA" || e.code === "INVALID_ARGUMENT");
}

async function fetchBlock(provider, n) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await provider.getBlock(n, true);
        } catch (e) {
            if (isParseError(e) || attempt >= RETRIES) { throw e; }
            await sleep(1000 * attempt);
        }
    }
}

function describeAuths(block) {
    const found = [ ];
    for (const tx of block.prefetchedTransactions) {
        if (tx.type !== 4 || !tx.authorizationList) { continue; }
        tx.authorizationList.forEach((a, i) => {
            if (!a.signature.isValid()) {
                found.push({ hash: tx.hash, index: i, yParity: a.signature._yParity });
            }
        });
    }
    return found;
}

(async function main() {
    const patched = isPatched();
    console.log(`ethers ${ version } (${ patched ? "PATCHED" : "NOT patched" })`);
    console.log(`RPC    ${ RPC }`);
    if (!patched) {
        console.log("\nWarning: this ethers does not have the EIP-7702 yParity fix.");
        console.log("Expect block " + TARGET + " to fail. Check that patches/ is in place and run npm install.\n");
    }

    const provider = new JsonRpcProvider(RPC, 56, { staticNetwork: true });

    try {
        const head = await provider.getBlockNumber();
        console.log(`Head   ${ head }`);
    } catch (e) {
        console.error(`\nCannot reach the RPC: ${ e.shortMessage || e.message }`);
        process.exit(2);
    }

    const from = TARGET - RANGE, to = TARGET + RANGE;
    console.log(`Range  ${ from } .. ${ to } (${ to - from + 1 } blocks)\n`);

    let ok = 0, failed = 0, rpcErrors = 0, sawKnownTx = false;
    const started = Date.now();

    for (let n = from; n <= to; n++) {
        const tag = (n === TARGET) ? "  <- target" : "";
        try {
            const block = await fetchBlock(provider, n);
            if (block == null) { throw new Error("block not found (is the RPC an archive node?)"); }

            const txs = block.prefetchedTransactions;
            const type4 = txs.filter((t) => t.type === 4).length;
            const invalid = describeAuths(block);
            if (txs.some((t) => t.hash === KNOWN_TX)) { sawKnownTx = true; }

            console.log(`OK    ${ n }  txs=${ String(txs.length).padStart(4) }  type4=${ type4 }${ tag }`);
            for (const a of invalid) {
                console.log(`        invalid authorization kept: tx ${ a.hash } auth[${ a.index }] yParity=${ a.yParity }`);
            }
            ok++;
        } catch (e) {
            if (isParseError(e)) {
                console.log(`FAIL  ${ n }  ${ e.shortMessage || e.message }${ tag }`);
                failed++;
            } else {
                console.log(`ERROR ${ n }  RPC problem: ${ e.shortMessage || e.message }${ tag }`);
                rpcErrors++;
            }
        }
    }

    // Also check the single-transaction path used by getTransaction
    let txCheck = "skipped";
    try {
        const tx = await provider.getTransaction(KNOWN_TX);
        txCheck = tx ? `OK (${ tx.authorizationList.length } authorization)` : "not found";
    } catch (e) {
        txCheck = isParseError(e) ? "FAIL: " + (e.shortMessage || e.message) : "RPC problem: " + (e.shortMessage || e.message);
        if (isParseError(e)) { failed++; }
    }

    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`\ngetTransaction(${ KNOWN_TX.substring(0, 10) }...): ${ txCheck }`);
    console.log(`\nSynced ${ ok }, parse failures ${ failed }, RPC errors ${ rpcErrors } in ${ secs }s`);
    if (!sawKnownTx && failed === 0 && rpcErrors === 0) {
        console.log("Note: the known transaction was not seen in the range.");
    }

    if (failed > 0) {
        console.log("\nRESULT: FAIL - ethers could not parse some blocks.");
        process.exit(1);
    }
    if (rpcErrors > 0) {
        console.log("\nRESULT: INCOMPLETE - some blocks could not be fetched; re-run or use another RPC.");
        process.exit(2);
    }
    console.log("\nRESULT: PASS - every block in the range synced, including " + TARGET + ".");
})();
