import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  generateDeterministicMintlayerAddress,
} from '../src/shared/bech32.ts';
import {
  generateWindows11Artifacts,
  parseMarginRatioPct,
} from '../src/server/mintlayerRpc.ts';
import { OrchestratorEngine } from '../src/server/orchestratorEngine.ts';

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_MAP: Record<string, number> = {};
for (let i = 0; i < BECH32_CHARSET.length; i += 1) {
  BECH32_MAP[BECH32_CHARSET[i]] = i;
}

function decodePayloadHex(addr: string): string {
  const lower = addr.trim().toLowerCase();
  const sep = lower.lastIndexOf('1');
  const data = lower.slice(sep + 1, -6);
  const bytes: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of data) {
    acc = (acc << 5) | BECH32_MAP[ch];
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  return Buffer.from(bytes).toString('hex');
}

function encodeScaleCompactBigInt(value: bigint): string {
  if (value < 64n) {
    return Buffer.from([Number(value << 2n)]).toString('hex');
  }
  if (value < 16_384n) {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(Number((value << 2n) | 1n), 0);
    return b.toString('hex');
  }
  if (value < 1_073_741_824n) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(Number((value << 2n) | 2n), 0);
    return b.toString('hex');
  }
  const bytes: number[] = [];
  let tmp = value;
  while (tmp > 0n) {
    bytes.push(Number(tmp & 0xffn));
    tmp >>= 8n;
  }
  while (bytes.length < 4) bytes.push(0);
  const header = ((bytes.length - 4) << 2) | 3;
  return Buffer.from([header, ...bytes]).toString('hex');
}

function buildRealisticScaleV1DecommTxHex(opts: {
  utxoTxIdHex: string;
  voutIndex: number;
  amountAtoms: bigint;
  destPkh20Hex: string;
  lockBlocks: bigint;
}): string {
  const voutBuf = Buffer.alloc(4);
  voutBuf.writeUInt32LE(opts.voutIndex, 0);
  return [
    '01', // Transaction::V1
    '00', // flags = 0 (compact)
    '04', // inputs.len = 1 (compact)
    '00', // TxInput::Utxo
    '00', // OutPointSourceId::Transaction
    opts.utxoTxIdHex, // 32-byte txid (NEVER contains pool_id!)
    voutBuf.toString('hex'), // 4-byte LE vout
    '04', // outputs.len = 1 (compact)
    '01', // TxOutput::LockThenTransfer
    '00', // OutputValue::Coin
    encodeScaleCompactBigInt(opts.amountAtoms), // Compact<Amount>
    '02', // Destination::PublicKeyHash
    opts.destPkh20Hex, // 20-byte PKH
    '02', // OutputTimeLock::ForBlockCount
    encodeScaleCompactBigInt(opts.lockBlocks), // Compact<u64> (7200 blocks)
  ].join('');
}

interface MockDaemonState {
  walletOpen: boolean;
  walletEncrypted: boolean;
  walletLocked: boolean;
  walletPassword: string;
  staking: boolean;
  seedPhrase: string;
  hotAddresses: string[];
  confirmedSpendableDecimal: string;
  pools: Array<Record<string, unknown>>;
  delegations: Array<Record<string, unknown>>;
  txStatuses: Record<string, Record<string, unknown>>;
  failNextSubmitTx: boolean;
  timeoutNextDelegationStake: boolean;
  listPoolsDelayMs: number;
  callLog: Array<{ method: string; params: unknown }>;
  nodeBestHeight: number;
}

function startMockRpcServer(
  handler: (
    method: string,
    params: unknown
  ) => Promise<{ result?: unknown; error?: { code: number; message: string } }>
): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        void (async () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            const parsed = JSON.parse(raw) as { id?: number; method: string; params: unknown };
            const outcome = await handler(parsed.method, parsed.params);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id ?? 1,
                ...(outcome.error ? { error: outcome.error } : { result: outcome.result }),
              })
            );
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                error: { code: -32603, message: err instanceof Error ? err.message : 'mock error' },
              })
            );
          }
        })();
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind mock loopback RPC server'));
        return;
      }
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function completeMainnetPreFlight(
  engine: OrchestratorEngine,
  mainAddr: string,
  coldAddr: string
): void {
  const addrRes = engine.updateWalletAddresses(mainAddr, coldAddr);
  assert.equal(addrRes.ok, true, `updateWalletAddresses failed: ${addrRes.error}`);
  const pkg = engine.vaultCrypto.revealBackupPayloadForUser();
  engine.markBackupExported();
  const [idxA, idxB] = engine.getState().vault.spotCheckIndices;
  const spotRes = engine.verifyBackupSpotCheck(
    pkg.words[idxA - 1],
    pkg.words[idxB - 1],
    pkg.checksumSha256.slice(0, 6)
  );
  assert.equal(spotRes.verified, true, 'Spot-check gate must pass');
}

async function runWave1OrchestratorSuite(): Promise<void> {
  const results: Array<{ suite: string; detail: string }> = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-poolops-wave1-orch-'));
  const prevUserData = process.env.ML_POOLOPS_USER_DATA_DIR;
  const prevDataRoot = process.env.ML_POOLOPS_DATA_ROOT;
  const prevNodeRpc = process.env.MINTLAYER_NODE_RPC_URL;
  const prevWalletRpc = process.env.MINTLAYER_WALLET_RPC_URL;

  const mainAddr = generateDeterministicMintlayerAddress('mtc', 'wave1-main-wallet');
  const coldAddr = generateDeterministicMintlayerAddress('mtc', 'wave1-cold-vault');
  const altColdAddr = generateDeterministicMintlayerAddress('mtc', 'wave1-pool-specific-cold');
  const attackerAddr = generateDeterministicMintlayerAddress('mtc', 'wave1-attacker-dest');
  const hotAddr = generateDeterministicMintlayerAddress('mtc', 'wave1-pc-hot-daemon');
  const poolId1 = generateDeterministicMintlayerAddress('mpool', 'wave1-pool-01');
  const poolId2 = generateDeterministicMintlayerAddress('mpool', 'wave1-pool-02');
  const foreignPoolId = generateDeterministicMintlayerAddress('mpool', 'wave1-foreign-pool');
  const delgId1 = generateDeterministicMintlayerAddress('mdelg', 'wave1-delg-01');

  const pool1PayloadHex = decodePayloadHex(poolId1);
  const coldPayloadHex = decodePayloadHex(coldAddr).slice(2);
  const attackerPayloadHex = decodePayloadHex(attackerAddr).slice(2);
  const utxoTxIdHex = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
  // Realistic Mintlayer SCALE Transaction::V1 (39,999.9 ML returned to coldAddr, locked 7200 blocks — NO poolId in txBytes!)
  const realTxBodyHex = buildRealisticScaleV1DecommTxHex({
    utxoTxIdHex,
    voutIndex: 0,
    amountAtoms: 3_999_990_000_000_000n,
    destPkh20Hex: coldPayloadHex,
    lockBlocks: 7200n,
  });
  // Realistic Mintlayer SCALE PartiallySignedTransaction::V1:
  // 0x40 || txBytes || witnesses(04 00) || input_utxos(containing pool1PayloadHex) || destinations || htlc_secrets || pool_info(containing pool1PayloadHex)
  const validUnsignedPtxHex =
    `40${realTxBodyHex}04000401${pool1PayloadHex}040102${coldPayloadHex}040004${pool1PayloadHex}`;
  // Realistic Mintlayer SCALE SignedTransaction: txBytes || witnesses(04 01 <sighash> <compact sig len> <64B sig>) — ZERO pool1PayloadHex!
  const mockWitnessHex = `040101${encodeScaleCompactBigInt(64n)}${'ab'.repeat(64)}`;
  const validSignedTxHex = `${realTxBodyHex}${mockWitnessHex}`;
  assert.equal(
    validSignedTxHex.includes(pool1PayloadHex),
    false,
    'Sanity check: real Mintlayer SignedTransaction must NOT contain pool_id bytes'
  );
  // Fee-drain attack: SAME coldAddr destination, altered return amount (1 atom instead of 39,999.9 ML!)
  const feeDrainTxBodyHex = buildRealisticScaleV1DecommTxHex({
    utxoTxIdHex,
    voutIndex: 0,
    amountAtoms: 1n,
    destPkh20Hex: coldPayloadHex,
    lockBlocks: 7200n,
  });
  const feeDrainSignedTxHex = `${feeDrainTxBodyHex}${mockWitnessHex}`;
  // Empty/unsigned witness attack: valid txBodyHex + unsigned witness 0400
  const emptyWitnessTxHex = `${realTxBodyHex}0400`;
  // Destination hijack attack: attackerAddr instead of coldAddr
  const swappedDestTxBodyHex = buildRealisticScaleV1DecommTxHex({
    utxoTxIdHex,
    voutIndex: 0,
    amountAtoms: 3_999_990_000_000_000n,
    destPkh20Hex: attackerPayloadHex,
    lockBlocks: 7200n,
  });
  const swappedDestSignedTxHex = `${swappedDestTxBodyHex}${mockWitnessHex}`;
  const unrelatedSignedTxHex = `0100040000${'ff'.repeat(32)}000000000400000402${'ee'.repeat(20)}${mockWitnessHex}`;

  const mockState: MockDaemonState = {
    walletOpen: true,
    walletEncrypted: true,
    walletLocked: false,
    walletPassword: 'Wave1-Strong-Password!2026',
    staking: false,
    seedPhrase:
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    hotAddresses: [hotAddr],
    confirmedSpendableDecimal: '500.9999999',
    pools: [
      {
        pool_id: poolId1,
        staker_balance: { decimal: '40000' },
        balance: { decimal: '125000' },
        cost_per_block: { decimal: '7.5' },
        margin_ratio_per_thousand: '8.2%',
        decommission_destination: coldAddr,
        decommissioned: false,
      },
    ],
    delegations: [
      {
        pool_id: poolId1,
        delegation_id: delgId1,
        balance: { decimal: '100.1234569' },
      },
    ],
    txStatuses: {},
    failNextSubmitTx: false,
    timeoutNextDelegationStake: false,
    listPoolsDelayMs: 0,
    callLog: [],
    nodeBestHeight: 825_000,
  };

  const mockNode = await startMockRpcServer(async (method) => {
    if (method === 'chainstate_info') {
      return {
        result: {
          best_block_height: mockState.nodeBestHeight,
          is_initial_block_download: false,
          best_block_timestamp: Math.floor(Date.now() / 1000),
        },
      };
    }
    if (method === 'p2p_get_peer_count') {
      return { result: 8 };
    }
    return { error: { code: -32601, message: `Method not found: ${method}` } };
  });

  const mockWallet = await startMockRpcServer(async (method, params) => {
    mockState.callLog.push({ method, params });
    const p = (params && typeof params === 'object' && !Array.isArray(params)
      ? params
      : {}) as Record<string, unknown>;

    switch (method) {
      case 'wallet_info':
        if (!mockState.walletOpen) {
          return { error: { code: -1, message: 'No wallet loaded' } };
        }
        return { result: { wallet_id: 'wave1-mock-wallet' } };
      case 'wallet_sync':
        return { result: null };
      case 'address_show':
        return { result: mockState.hotAddresses.map((address, i) => ({ index: i, address })) };
      case 'address_new':
        return { result: { address: mockState.hotAddresses[0] } };
      case 'account_balance':
        return { result: { coins: { decimal: mockState.confirmedSpendableDecimal } } };
      case 'staking_status':
        return { result: mockState.staking ? 'Staking' : 'NotStaking' };
      case 'staking_start':
        if (mockState.walletLocked) {
          return { error: { code: -1, message: 'Wallet is locked; cannot decrypt private keys' } };
        }
        mockState.staking = true;
        return { result: null };
      case 'staking_stop':
        mockState.staking = false;
        return { result: null };
      case 'staking_list_created_block_ids':
        return { result: [] };
      case 'staking_list_pools':
        if (mockState.listPoolsDelayMs > 0) {
          await new Promise<void>((r) => setTimeout(r, mockState.listPoolsDelayMs));
        }
        return { result: structuredClone(mockState.pools) };
      case 'delegation_list_ids':
        return { result: structuredClone(mockState.delegations) };
      case 'wallet_create':
        mockState.walletOpen = true;
        mockState.walletEncrypted = false;
        mockState.walletLocked = false;
        return { result: { mnemonic: mockState.seedPhrase } };
      case 'wallet_recover':
        mockState.walletOpen = true;
        mockState.walletEncrypted = false;
        mockState.walletLocked = false;
        return { result: {} };
      case 'wallet_encrypt_private_keys':
        mockState.walletEncrypted = true;
        mockState.walletPassword = String(p.password || '');
        mockState.walletLocked = true;
        return { result: null };
      case 'wallet_lock_private_keys':
        if (!mockState.walletEncrypted) {
          return { error: { code: -1, message: 'Wallet is not encrypted' } };
        }
        mockState.walletLocked = true;
        mockState.staking = false;
        return { result: null };
      case 'wallet_unlock_private_keys':
        if (String(p.password || '') !== mockState.walletPassword) {
          return { error: { code: -1, message: 'Invalid password — decrypt failed' } };
        }
        mockState.walletLocked = false;
        return { result: null };
      case 'wallet_show_seed_phrase':
        if (mockState.walletLocked) {
          return { error: { code: -1, message: 'Wallet is locked' } };
        }
        return { result: { seed_phrase: mockState.seedPhrase.split(' ') } };
      case 'staking_decommission_pool_request':
        return { result: { tx: validUnsignedPtxHex } };
      case 'transaction_inspect':
        return { error: { code: -32601, message: 'Method not found' } };
      case 'node_submit_transaction':
        if (mockState.failNextSubmitTx) {
          mockState.failNextSubmitTx = false;
          return { error: { code: -1, message: 'Mempool rejected transaction' } };
        }
        // Simulate on-chain pool exit upon broadcast
        mockState.pools = mockState.pools.filter((x) => x.pool_id !== poolId1);
        return { result: { tx_id: 'b'.repeat(64) } };
      case 'staking_sweep_delegation':
        return { result: { tx_id: 'c'.repeat(64) } };
      case 'delegation_withdraw':
        return { result: { tx_id: 'd'.repeat(64) } };
      case 'address_send':
        return { result: { tx_id: 'e'.repeat(64) } };
      case 'address_sweep_spendable':
        return { result: { tx_id: 'f'.repeat(64) } };
      case 'staking_create_pool':
        return { result: { tx_id: '1'.repeat(64) } };
      case 'delegation_create':
        return { result: { delegation_id: delgId1 } };
      case 'delegation_stake':
        if (mockState.timeoutNextDelegationStake) {
          mockState.timeoutNextDelegationStake = false;
          return { error: { code: -32000, message: 'Request timed out waiting for UTXO selection' } };
        }
        return { result: { tx_id: '2'.repeat(64) } };
      case 'transaction_get': {
        const txId = String(p.transaction_id || '');
        const entry = mockState.txStatuses[txId];
        if (entry) return { result: entry };
        return { error: { code: -1, message: 'Transaction not found' } };
      }
      default:
        return { error: { code: -32601, message: `Method not found: ${method}` } };
    }
  });

  try {
    process.env.ML_POOLOPS_DATA_ROOT = tempRoot;
    process.env.MINTLAYER_NODE_RPC_URL = mockNode.url;
    process.env.MINTLAYER_WALLET_RPC_URL = mockWallet.url;

    // -------------------------------------------------------------------------
    // SUITE 1: P0-1 Cold Decommission Anchoring, Persistence, Deferred Sweep & Verified Broadcast
    // -------------------------------------------------------------------------
    {
      const dataDir = path.join(tempRoot, 'suite1-p0-1');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      const engine = new OrchestratorEngine();
      let persistedNonce = '';
      try {
        completeMainnetPreFlight(engine, mainAddr, coldAddr);
        engine.setCompanionCallbackBaseUrlResolver(() => 'https://192.168.1.50:3001');
        assert.equal(engine.setMode('mainnet').ok, true);
        const syncRes = await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(syncRes.ok, true, syncRes.error);

        // Reject invalid poolId and non-operated poolId
        const badPoolRes = await engine.requestColdDecommissionHex('not-a-pool');
        assert.equal(badPoolRes.ok, false);
        const foreignPoolRes = await engine.requestColdDecommissionHex(foreignPoolId);
        assert.equal(foreignPoolRes.ok, false);

        // Reject caller-supplied outputAddress override
        const overrideRes = await engine.requestColdDecommissionHex(poolId1, attackerAddr);
        assert.equal(overrideRes.ok, false, 'Caller outputAddress override MUST be rejected');

        // Perform permanent decommission: must build anchored PTX + nonce + HTTPS callback AND DEFER staking_sweep_delegation
        const poolObj = engine.getState().pools.find((p) => p.poolAddress === poolId1)!;
        assert.ok(poolObj);
        poolObj.selfDelegation.stakedMl = 100;
        poolObj.selfDelegation.enabled = true;
        mockState.callLog.length = 0;

        const decommRes = await engine.performPoolAction(poolObj.id, 'decommission_permanent');
        assert.equal(decommRes.ok, true, decommRes.error);
        const sweepCallsBeforeBroadcast = mockState.callLog.filter(
          (c) => c.method === 'staking_sweep_delegation'
        );
        assert.equal(
          sweepCallsBeforeBroadcast.length,
          0,
          'staking_sweep_delegation MUST be deferred until after Cold Decommission broadcast succeeds'
        );

        const pendingReq = engine.getState().pendingColdDecommissionRequests[poolId1];
        assert.ok(pendingReq, 'Pending cold decommission request must be registered');
        assert.equal(pendingReq.outputAddress, coldAddr);
        assert.ok(
          pendingReq.deepLinkUri.includes('callback_url=https%3A%2F%2F192.168.1.50%3A3001%2Fapi%2Fpoolops%2Fv1%2Fcold-decommission%2Fbroadcast'),
          `deepLinkUri missing HTTPS callback_url: ${pendingReq.deepLinkUri}`
        );
        const nonceMatch = /[?&]nonce=([0-9a-f]{64})/.exec(pendingReq.deepLinkUri);
        assert.ok(nonceMatch, 'deepLinkUri must embed 64-hex single-use broadcast nonce');
        persistedNonce = nonceMatch[1];

        const persistedFile = path.join(dataDir, 'pending-cold-decommission.json');
        assert.equal(fs.existsSync(persistedFile), true, 'pending-cold-decommission.json must be persisted');
      } finally {
        engine.dispose();
      }

      // Restart engine and verify pending cold-decommission state & nonce survive restart
      const restarted = new OrchestratorEngine();
      try {
        assert.equal(restarted.setMode('mainnet').ok, true);
        const restoredPending = restarted.getState().pendingColdDecommissionRequests[poolId1];
        assert.ok(restoredPending, 'Pending cold-decommission request must survive engine restart');

        // Reject missing/wrong nonce without clearing pending request
        const noNonceRes = await restarted.broadcastSignedTransaction(validSignedTxHex, {
          expectedPoolId: poolId1,
          requirePendingMatch: true,
          requireBroadcastNonce: true,
        });
        assert.equal(noNonceRes.ok, false);
        assert.ok(restarted.getState().pendingColdDecommissionRequests[poolId1]);

        const wrongNonceRes = await restarted.broadcastSignedTransaction(validSignedTxHex, {
          expectedPoolId: poolId1,
          requirePendingMatch: true,
          broadcastNonce: '0'.repeat(64),
          requireBroadcastNonce: true,
        });
        assert.equal(wrongNonceRes.ok, false);
        assert.ok(restarted.getState().pendingColdDecommissionRequests[poolId1]);

        // Reject raw unsigned PTX hex even with valid nonce
        mockState.callLog.length = 0;
        const unsignedReject = await restarted.broadcastSignedTransaction(validUnsignedPtxHex, {
          expectedPoolId: poolId1,
          requirePendingMatch: true,
          broadcastNonce: persistedNonce,
          requireBroadcastNonce: true,
        });
        assert.equal(unsignedReject.ok, false, 'Raw unsigned PTX must be rejected');
        assert.equal(
          mockState.callLog.filter((c) => c.method === 'node_submit_transaction').length,
          0
        );
        assert.ok(restarted.getState().pendingColdDecommissionRequests[poolId1]);

        // Reject fee-drain (same coldAddr, altered amount = 1 atom!), empty witness, swapped-dest, and unrelated signed txs
        const feeDrainReject = await restarted.broadcastSignedTransaction(feeDrainSignedTxHex, {
          expectedPoolId: poolId1,
          requirePendingMatch: true,
          broadcastNonce: persistedNonce,
          requireBroadcastNonce: true,
        });
        assert.equal(
          feeDrainReject.ok,
          false,
          'Fee-drained signed tx (altered return amount with same coldAddr) MUST be rejected'
        );

        const emptyWitnessReject = await restarted.broadcastSignedTransaction(emptyWitnessTxHex, {
          expectedPoolId: poolId1,
          requirePendingMatch: true,
          broadcastNonce: persistedNonce,
          requireBroadcastNonce: true,
        });
        assert.equal(
          emptyWitnessReject.ok,
          false,
          'Signed tx with empty/unsigned witness (0400) MUST be rejected'
        );

        const swapReject = await restarted.broadcastSignedTransaction(swappedDestSignedTxHex, {
          expectedPoolId: poolId1,
          requirePendingMatch: true,
          broadcastNonce: persistedNonce,
          requireBroadcastNonce: true,
        });
        assert.equal(swapReject.ok, false, 'Destination-swapped signed tx must be rejected');

        const unrelatedReject = await restarted.broadcastSignedTransaction(unrelatedSignedTxHex, {
          expectedPoolId: poolId1,
          requirePendingMatch: true,
          broadcastNonce: persistedNonce,
          requireBroadcastNonce: true,
        });
        assert.equal(unrelatedReject.ok, false, 'Unrelated signed tx must be rejected');
        assert.equal(
          mockState.callLog.filter((c) => c.method === 'node_submit_transaction').length,
          0
        );
        assert.ok(restarted.getState().pendingColdDecommissionRequests[poolId1]);

        // Reject when node_submit_transaction fails — pending state MUST remain intact for retry
        mockState.failNextSubmitTx = true;
        const rpcFailRes = await restarted.broadcastSignedTransaction(validSignedTxHex, {
          expectedPoolId: poolId1,
          requirePendingMatch: true,
          broadcastNonce: persistedNonce,
          requireBroadcastNonce: true,
        });
        assert.equal(rpcFailRes.ok, false);
        assert.ok(
          restarted.getState().pendingColdDecommissionRequests[poolId1],
          'Failed node_submit_transaction must NOT clear pending request'
        );

        // Now broadcast valid signed tx with valid nonce — succeeds, clears pending, and runs deferred sweep!
        mockState.callLog.length = 0;
        const okBroadcast = await restarted.broadcastSignedTransaction(validSignedTxHex, {
          expectedPoolId: poolId1,
          requirePendingMatch: true,
          broadcastNonce: persistedNonce,
          requireBroadcastNonce: true,
        });
        assert.equal(okBroadcast.ok, true, okBroadcast.error);
        assert.equal(okBroadcast.txId, 'b'.repeat(64));
        assert.equal(restarted.getState().pendingColdDecommissionRequests[poolId1], undefined);
        assert.equal(
          mockState.callLog.filter((c) => c.method === 'staking_sweep_delegation').length,
          1,
          'Deferred staking_sweep_delegation MUST execute after Cold Decommission broadcast succeeds'
        );

        // Single-use nonce replay must be rejected
        const replayRes = await restarted.broadcastSignedTransaction(validSignedTxHex, {
          expectedPoolId: poolId1,
          requirePendingMatch: true,
          broadcastNonce: persistedNonce,
          requireBroadcastNonce: true,
        });
        assert.equal(replayRes.ok, false, 'Replaying consumed broadcastNonce must fail');
      } finally {
        restarted.dispose();
      }

      results.push({
        suite: 'P0-1 Cold Decommission Engine (Anchoring, Persistence, Deferred Sweep & Nonce Verification)',
        detail:
          'Rejected caller overrides, unsigned PTX, swapped/unrelated tx, and bad nonces; persisted across restart; deferred self-delegation sweep until post-broadcast.',
      });
    }

    // Restore mock pool1 for remaining suites
    mockState.pools = [
      {
        pool_id: poolId1,
        staker_balance: { decimal: '40000' },
        balance: { decimal: '125000' },
        cost_per_block: { decimal: '7.5' },
        margin_ratio_per_thousand: '8.2%',
        decommission_destination: altColdAddr,
        decommissioned: false,
      },
    ];

    // -------------------------------------------------------------------------
    // SUITE 2: P0-2 Autopilot Isolation & modeEpoch Race Guard
    // -------------------------------------------------------------------------
    {
      const dataDir = path.join(tempRoot, 'suite2-p0-2');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      const engine = new OrchestratorEngine();
      try {
        assert.equal(
          engine.getState().rewardStrategy.launchBehavior,
          'manual_hold',
          'Default launchBehavior must be manual_hold'
        );
        completeMainnetPreFlight(engine, mainAddr, coldAddr);
        // Even if simulation sets auto_launch, switching to Mainnet must force manual_hold
        engine.updateRewardStrategy({ launchBehavior: 'auto_launch' });
        assert.equal(engine.setMode('mainnet').ok, true);
        assert.equal(
          engine.getState().rewardStrategy.launchBehavior,
          'manual_hold',
          'Entering Mainnet must force launchBehavior = manual_hold'
        );
        engine.updateRewardStrategy({ launchBehavior: 'auto_launch' });
        assert.equal(
          engine.getState().rewardStrategy.launchBehavior,
          'manual_hold',
          'Mainnet must keep launchBehavior = manual_hold'
        );

        // Give wallet 120,000 ML spendable, unlock it, enable autopilot, run stepMainnetAutopilot -> ZERO staking_create_pool!
        mockState.confirmedSpendableDecimal = '120000';
        mockState.staking = true;
        engine.setAutopilot(true);
        mockState.callLog.length = 0;

        await (engine as unknown as { stepMainnetAutopilot: () => Promise<void> }).stepMainnetAutopilot();
        assert.equal(
          mockState.callLog.filter((c) => c.method === 'staking_create_pool').length,
          0,
          'stepMainnetAutopilot must NEVER autonomously call staking_create_pool on Mainnet'
        );

        const bgSpawn = await (
          engine as unknown as {
            tryAutoSpawnPoolFromReserveUnlocked: (force: boolean) => Promise<{ ok: boolean }>;
          }
        ).tryAutoSpawnPoolFromReserveUnlocked(false);
        assert.equal(bgSpawn.ok, false, 'tryAutoSpawnPoolFromReserveUnlocked(false) must be blocked on Mainnet');

        // Race test: start slow Mainnet sync, immediately switch to simulation mid-flight -> must abort without corrupting mainnet-pools.json
        mockState.listPoolsDelayMs = 200;
        const syncPromise = engine.syncLiveMainnetFromWalletRpc(true);
        await new Promise<void>((r) => setTimeout(r, 30));
        assert.equal(engine.setMode('simulation').ok, true);
        const raceRes = await syncPromise;
        mockState.listPoolsDelayMs = 0;

        assert.equal(raceRes.ok, false, 'In-flight Mainnet sync must abort when mode switches mid-flight');
        assert.equal(engine.getState().mode, 'simulation');
        const persistedMainnetPools = engine.userDataStore.loadMainnetPools();
        assert.ok(
          persistedMainnetPools.every((p) => p.poolAddress === poolId1),
          `mainnet-pools.json must not contain simulation pools (got ${persistedMainnetPools.map((p) => p.poolAddress).join(', ')})`
        );
      } finally {
        mockState.listPoolsDelayMs = 0;
        engine.dispose();
      }

      results.push({
        suite: 'P0-2 Mainnet Autopilot Isolation & modeEpoch Race Guard',
        detail:
          'Enforced manual_hold on Mainnet, blocked autonomous staking_create_pool, and aborted mid-flight sync on setMode without corrupting mainnet-pools.json.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 3: P1-3 Seed Reveal Password Re-Verification & Mandatory Hot Seed Encryption
    // -------------------------------------------------------------------------
    {
      const dataDir = path.join(tempRoot, 'suite3-p1-3');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      const engine = new OrchestratorEngine();
      try {
        mockState.callLog.length = 0;
        // Reject empty and short encryptionPassword before calling wallet_create
        const emptyPassRes = await engine.createOrRecoverDaemonHotWallet({
          action: 'create',
          encryptionPassword: '',
        });
        assert.equal(emptyPassRes.ok, false, 'Empty encryptionPassword must be rejected');
        const shortPassRes = await engine.createOrRecoverDaemonHotWallet({
          action: 'create',
          encryptionPassword: 'short',
        });
        assert.equal(shortPassRes.ok, false, 'Short encryptionPassword (<8 chars) must be rejected');
        assert.equal(
          mockState.callLog.filter((c) => c.method === 'wallet_create').length,
          0,
          'wallet_create must not be called with missing/short password'
        );

        // Create with strong password -> encrypts & unlocks
        const goodPass = 'Wave1-Strong-Password!2026';
        const createRes = await engine.createOrRecoverDaemonHotWallet({
          action: 'create',
          encryptionPassword: goodPass,
        });
        assert.equal(createRes.ok, true, createRes.error);
        assert.equal(engine.getWalletLockState(), 'unlocked');

        // Reveal seed on already-unlocked wallet: must REJECT missing password and wrong password
        const missingPwReveal = await engine.revealDaemonHotWalletSeed({ confirmReveal: true });
        assert.equal(missingPwReveal.ok, false, 'Seed reveal without password must be rejected');

        mockState.callLog.length = 0;
        const wrongPwReveal = await engine.revealDaemonHotWalletSeed({
          confirmReveal: true,
          password: 'WrongPassword123!',
        });
        assert.equal(wrongPwReveal.ok, false, 'Seed reveal with wrong password must be rejected even when previously unlocked');
        assert.equal(
          mockState.callLog.filter((c) => c.method === 'wallet_show_seed_phrase').length,
          0,
          'wallet_show_seed_phrase must never run when password re-verification fails'
        );
        assert.equal(engine.getWalletLockState(), 'locked');

        // Reveal seed while wallet is LOCKED with valid password -> succeeds AND re-locks immediately afterwards!
        mockState.callLog.length = 0;
        const lockedReveal = await engine.revealDaemonHotWalletSeed({
          confirmReveal: true,
          password: goodPass,
        });
        assert.equal(lockedReveal.ok, true, lockedReveal.error);
        assert.equal(lockedReveal.mnemonic, mockState.seedPhrase);
        assert.equal(
          engine.getWalletLockState(),
          'locked',
          'Previously locked wallet MUST be re-locked immediately after revealing seed'
        );
        assert.equal(mockState.walletLocked, true, 'Daemon wallet must be locked after reveal');
      } finally {
        engine.dispose();
      }

      results.push({
        suite: 'P1-3 Password-Gated Seed Reveal & Mandatory Hot Seed Encryption',
        detail:
          'Blocked unencrypted hot wallet creation, forced password re-verification on unlocked wallet, and re-locked previously locked wallet post-reveal.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 4: P1-4 & P1-5 Safe Sweeps, BigInt Floor Math, Harvest Confirmation & Double-Stake Guard
    // -------------------------------------------------------------------------
    {
      const dataDir = path.join(tempRoot, 'suite4-p1-4-5');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      const engine = new OrchestratorEngine();
      try {
        mockState.walletLocked = false;
        mockState.staking = true;
        mockState.confirmedSpendableDecimal = '500.9999999';
        mockState.delegations = [
          {
            pool_id: poolId1,
            delegation_id: delgId1,
            balance: { decimal: '100.1234569' },
          },
        ];

        completeMainnetPreFlight(engine, mainAddr, coldAddr);
        assert.equal(engine.setMode('mainnet').ok, true);
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);

        // 1. Toggling Sweep Mode on Mainnet must NOT queue or drain hot wallet
        mockState.callLog.length = 0;
        const toggleRes = engine.updateRewardStrategy({ mode: 'sweep_to_wallet' });
        assert.equal(toggleRes.ok, true);
        assert.equal(engine.getState().rewardStrategy.pendingUnlockedSweepMl, 0);
        assert.equal(
          mockState.callLog.filter(
            (c) => c.method === 'address_send' || c.method === 'address_sweep_spendable'
          ).length,
          0,
          'Switching to Sweep Mode on Mainnet must NEVER auto-drain hot wallet'
        );

        // 2. Explicit reserve sweep must reserve pendingSelfDelegationTargetMl (200) + gas buffer (2.5)
        //    and floor-truncate 500.9999999 - 202.5 = 298.499999 via address_send (NEVER address_sweep_spendable)
        const pool1 = engine.getState().pools.find((p) => p.poolAddress === poolId1)!;
        pool1.pendingSelfDelegationTargetMl = 200;
        engine.getState().rewardStrategy.pendingUnlockedSweepMl = 500;
        mockState.callLog.length = 0;
        await (
          engine as unknown as { sweepMainnetStagingReserveUnlocked: () => Promise<void> }
        ).sweepMainnetStagingReserveUnlocked();

        assert.equal(
          mockState.callLog.filter((c) => c.method === 'address_sweep_spendable').length,
          0,
          'address_sweep_spendable (all: true) must never be called'
        );
        const sendCalls = mockState.callLog.filter((c) => c.method === 'address_send');
        assert.equal(sendCalls.length, 1);
        const sentAmount = (sendCalls[0].params as { amount?: { decimal?: string } })?.amount?.decimal;
        assert.equal(
          sentAmount,
          '298.499999',
          `Expected floor-truncated safe sweep 298.499999 (reserving 200 self-delg + 2.5 gas), got ${sentAmount}`
        );
        const sweepTaxRow = engine.getState().taxLedger.find((e) => e.eventType === 'reward_sweep');
        assert.equal(
          sweepTaxRow?.txHash,
          'e'.repeat(64),
          'Sweep tax event must record the real RPC tx_id'
        );

        // 3. Floor-truncated harvest math: 100.1234569 - 100 => 0.123456 (NEVER 0.123457!)
        pool1.pendingSelfDelegationTargetMl = null;
        pool1.selfDelegation.stakedMl = 100;
        pool1.selfDelegation.lastHarvestAt = null;
        pool1.selfDelegation.pendingHarvestTxId = null;
        assert.equal((await engine.syncLiveMainnetFromWalletRpc(true)).ok, true);
        assert.equal(
          pool1.selfDelegation.pendingRewardsMl,
          0.123456,
          `Expected floor-truncated 0.123456 ML rewards, got ${pool1.selfDelegation.pendingRewardsMl}`
        );
        mockState.callLog.length = 0;
        const harvestRes = await engine.performPoolAction(pool1.id, 'harvest_now');
        assert.equal(harvestRes.ok, true, harvestRes.error);
        const withdrawCall = mockState.callLog.find((c) => c.method === 'delegation_withdraw');
        assert.equal(
          (withdrawCall?.params as { amount?: { decimal?: string } })?.amount?.decimal,
          '0.123456',
          'delegation_withdraw must use floor-truncated decimal'
        );

        // 4. Remove blind 30-min pendingHarvestTxId clear: tx still InMempool after 45 min MUST stay pending!
        const pendingHarvestHash = 'd'.repeat(64);
        pool1.selfDelegation.pendingHarvestTxId = pendingHarvestHash;
        pool1.selfDelegation.lastHarvestAt = new Date(Date.now() - 45 * 60_000).toISOString();
        mockState.txStatuses[pendingHarvestHash] = { state: 'InMempool' };
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(
          pool1.selfDelegation.pendingHarvestTxId,
          pendingHarvestHash,
          'pendingHarvestTxId MUST NOT blindly clear after 30m while tx is still in mempool'
        );
        assert.equal(pool1.selfDelegation.pendingRewardsMl, 0);

        // Once verified Abandoned/evicted, pendingHarvestTxId clears cleanly
        mockState.txStatuses[pendingHarvestHash] = { state: 'Abandoned' };
        await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(
          pool1.selfDelegation.pendingHarvestTxId,
          null,
          'Verified abandoned harvest tx should clear pendingHarvestTxId'
        );

        // 5. Double-stake prevention on delegation_stake timeout + balance reconciliation
        pool1.selfDelegation.stakedMl = 100;
        pool1.pendingSelfDelegationTargetMl = 50;
        mockState.delegations = [
          { pool_id: poolId1, delegation_id: delgId1, balance: { decimal: '100' } },
        ];
        mockState.timeoutNextDelegationStake = true;
        mockState.callLog.length = 0;

        const firstTry = await (
          engine as unknown as {
            advancePendingMainnetSelfDelegation: (p: typeof pool1) => Promise<boolean>;
          }
        ).advancePendingMainnetSelfDelegation(pool1);
        assert.equal(firstTry, false);
        assert.equal(mockState.callLog.filter((c) => c.method === 'delegation_stake').length, 1);

        // Immediate retry while timeout cooldown is active must NOT fire a second delegation_stake!
        const secondTry = await (
          engine as unknown as {
            advancePendingMainnetSelfDelegation: (p: typeof pool1) => Promise<boolean>;
          }
        ).advancePendingMainnetSelfDelegation(pool1);
        assert.equal(secondTry, false);
        assert.equal(
          mockState.callLog.filter((c) => c.method === 'delegation_stake').length,
          1,
          'Must NOT blindly retry delegation_stake after ambiguous timeout'
        );

        // Now simulate the timed-out tx landing on-chain (balance jumps 100 -> 150) -> reconciles with 0 extra stakes!
        mockState.delegations = [
          { pool_id: poolId1, delegation_id: delgId1, balance: { decimal: '150' } },
        ];
        const reconciled = await (
          engine as unknown as {
            advancePendingMainnetSelfDelegation: (p: typeof pool1) => Promise<boolean>;
          }
        ).advancePendingMainnetSelfDelegation(pool1);
        assert.equal(reconciled, true);
        assert.equal(pool1.pendingSelfDelegationTargetMl, null);
        assert.equal(pool1.selfDelegation.stakedMl, 150);
        assert.equal(
          mockState.callLog.filter((c) => c.method === 'delegation_stake').length,
          1,
          'Reconciled live delegation balance must prevent double-staking'
        );
      } finally {
        engine.dispose();
      }

      results.push({
        suite: 'P1-4 & P1-5 Safe Sweeps, BigInt Floor Math, Harvest Verification & Double-Stake Guard',
        detail:
          'Prevented auto-drain on Sweep toggle, reserved self-delegation + gas in BigInt atoms, verified harvest tx status past 30m, and reconciled timed-out delegation_stake.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 5: P1-6 & P1-7 On-Chain Sync, Deterministic CREATING_POOL, Custody Separation & Tri-State Lock
    // -------------------------------------------------------------------------
    {
      const dataDir = path.join(tempRoot, 'suite5-p1-6-7');
      process.env.ML_POOLOPS_USER_DATA_DIR = dataDir;
      const engine = new OrchestratorEngine();
      try {
        // Test parseMarginRatioPct helper
        assert.equal(parseMarginRatioPct('8.2%'), 8.2);
        assert.equal(parseMarginRatioPct(50), 5);
        assert.equal(parseMarginRatioPct('35'), 3.5);

        // Reject main === cold in updateWalletAddresses
        const sameAddrRes = engine.updateWalletAddresses(mainAddr, mainAddr);
        assert.equal(sameAddrRes.ok, false, 'updateWalletAddresses must reject main === cold');

        // Probe fresh daemon with NotStaking -> tri-state lock MUST be 'unknown', NOT 'unlocked'
        mockState.staking = false;
        mockState.walletLocked = false;
        mockState.confirmedSpendableDecimal = '50000';
        await engine.probeLiveDaemonWallet();
        assert.equal(
          engine.getWalletLockState(),
          'unknown',
          'Fresh NotStaking probe must report walletLockState = unknown (never falsely unlocked)'
        );

        // Reject Hot-as-Cold once daemon hot address is known
        const hotAsColdRes = engine.updateWalletAddresses(mainAddr, hotAddr);
        assert.equal(
          hotAsColdRes.ok,
          false,
          'updateWalletAddresses must reject PC daemon hot wallet address as Cold Decommission Address'
        );

        completeMainnetPreFlight(engine, mainAddr, coldAddr);
        assert.equal(engine.setMode('mainnet').ok, true);

        // Sync real on-chain immutable pool params (7.5 ML/block, 8.2%, altColdAddr)
        const syncRes = await engine.syncLiveMainnetFromWalletRpc(true);
        assert.equal(syncRes.ok, true, syncRes.error);
        const syncedPool = engine.getState().pools.find((p) => p.poolAddress === poolId1)!;
        assert.equal(syncedPool.costPerBlockMl, 7.5, 'Must sync real on-chain cost_per_block');
        assert.equal(syncedPool.marginRatioPct, 8.2, 'Must sync real on-chain margin_ratio_per_thousand');
        assert.equal(
          syncedPool.coldDecommissionAddress,
          altColdAddr,
          'Must sync real on-chain decommission_destination instead of global cold address'
        );

        // Pre-flight check must NOT falsely report "Hot wallet unlocked" when lock state is unknown
        const chainSyncCheck = engine.getState().preFlightChecks.find((c) => c.id === 'chain-sync');
        assert.equal(chainSyncCheck?.status, 'fail');
        assert.ok(!chainSyncCheck?.detail.includes('Hot wallet unlocked'));

        // createMainnetPoolConfirmed must block while walletLockState === 'unknown'
        mockState.callLog.length = 0;
        const lockedCreate = await engine.createMainnetPoolConfirmed({ count: 1, pledgeMl: 40_000 });
        assert.equal(lockedCreate.ok, false, 'createMainnetPoolConfirmed must reject unverified lock state');
        assert.equal(mockState.callLog.filter((c) => c.method === 'staking_create_pool').length, 0);

        // Explicitly unlock wallet -> now test pre-loop confirmedSpendableMl check (50,000 ML < 2 * 45,025 ML)
        assert.equal((await engine.unlockDaemonHotWallet(mockState.walletPassword)).ok, true);
        assert.equal(engine.getWalletLockState(), 'unlocked');
        mockState.callLog.length = 0;
        const lowBalCreate = await engine.createMainnetPoolConfirmed({
          count: 2,
          pledgeMl: 40_000,
          selfDelegationMl: 5_000,
        });
        assert.equal(
          lowBalCreate.ok,
          false,
          'createMainnetPoolConfirmed must reject multi-pool launch when confirmedSpendableMl is insufficient'
        );
        assert.equal(mockState.callLog.filter((c) => c.method === 'staking_create_pool').length, 0);

        // Deterministic CREATING_POOL binding with 2 concurrent creating pools & no creation_tx_id
        const creatingA = structuredClone(syncedPool);
        creatingA.id = 'pool-creating-a';
        creatingA.label = 'Pool #02';
        creatingA.poolAddress = 'pending-tx:tx-a';
        creatingA.state = 'CREATING_POOL';
        creatingA.pendingCreationTxId = 'tx-a';
        creatingA.pledgeMl = 40_000;
        creatingA.costPerBlockMl = 2;
        creatingA.marginRatioPct = 3.5;
        creatingA.coldDecommissionAddress = coldAddr;

        const creatingB = structuredClone(syncedPool);
        creatingB.id = 'pool-creating-b';
        creatingB.label = 'Pool #03';
        creatingB.poolAddress = 'pending-tx:tx-b';
        creatingB.state = 'CREATING_POOL';
        creatingB.pendingCreationTxId = 'tx-b';
        creatingB.pledgeMl = 45_000;
        creatingB.costPerBlockMl = 5;
        creatingB.marginRatioPct = 6.0;
        creatingB.coldDecommissionAddress = coldAddr;

        engine.getState().pools.push(creatingA, creatingB);
        mockState.pools.push({
          pool_id: poolId2,
          staker_balance: { decimal: '45000' },
          balance: { decimal: '45000' },
          cost_per_block: { decimal: '5' },
          margin_ratio_per_thousand: '6.0%',
          decommission_destination: coldAddr,
          decommissioned: false,
        });

        await engine.syncLiveMainnetFromWalletRpc(true);
        const boundPool = engine.getState().pools.find((p) => p.poolAddress === poolId2);
        assert.equal(
          boundPool?.id,
          'pool-creating-b',
          'Deterministic CREATING_POOL matching must bind Pool #03 (45k / 5 / 6.0%) rather than blindly taking Pool #02'
        );
      } finally {
        engine.dispose();
      }

      results.push({
        suite: 'P1-6 & P1-7 On-Chain Sync, Deterministic CREATING_POOL, Custody Separation & Tri-State Lock',
        detail:
          'Synced immutable on-chain pool fields, bound concurrent CREATING_POOL deterministically, blocked Main==Cold & Hot-as-Cold, and gated pool creation on verified unlock & spendable balance.',
      });
    }

    // -------------------------------------------------------------------------
    // SUITE 6: P1-11 Hardened Windows PowerShell Watchdog & Auto-Updater Artifacts
    // -------------------------------------------------------------------------
    {
      const artifacts = generateWindows11Artifacts({
        autoResumeAfterReboot: true,
        keepPcAwakeWhileStaking: true,
        expressVpnDropGuard: true,
        nodeRpcBind: '127.0.0.1:3030',
        walletRpcBind: '127.0.0.1:3034',
      });
      const watchdog = artifacts.find((a) => a.filename === 'ml-poolops-watchdog.ps1')?.content || '';
      const updater = artifacts.find((a) => a.filename === 'ml-poolops-autoupdater.ps1')?.content || '';
      assert.ok(watchdog.length > 500, 'Watchdog script missing');
      assert.ok(updater.length > 500, 'Auto-updater script missing');

      for (const [name, script] of [
        ['watchdog', watchdog],
        ['updater', updater],
      ] as const) {
        assert.ok(
          script.includes("'^v\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$'"),
          `${name} must validate semver tag format`
        );
        assert.ok(
          script.includes('Assert-AllowedGitHubReleaseUrl'),
          `${name} must pin GitHub HTTPS release download URLs`
        );
        assert.ok(
          script.includes("'^https://github\\.com/mintlayer/mintlayer-core/releases/download/'"),
          `${name} must allowlist github.com/mintlayer/mintlayer-core/releases/download/`
        );
        assert.ok(
          script.includes('Resolve-ExpectedSha256') && script.includes("^[a-f0-9]{64}$"),
          `${name} must anchor SHA-256 regex with exact filename matching`
        );
        assert.ok(
          script.includes('Assert-SafeZipArchive') &&
            script.includes('[System.IO.Compression.ZipFile]::OpenRead'),
          `${name} must check archive entries for Zip-Slip before Expand-Archive`
        );
        assert.ok(
          script.includes('"method":"staking_stop"') && script.includes('taskkill.exe /PID'),
          `${name} must quiesce staking via RPC and attempt graceful console stop before Force`
        );
        assert.ok(
          !script.includes('CloseMainWindow()'),
          `${name} must not rely on CloseMainWindow() for console daemons`
        );
      }

      assert.ok(
        watchdog.includes('Get-ChildItem -Path $resolvedDir -Recurse -Filter "node-daemon.exe"'),
        'Resolve-MintlayerBinaries must recursively locate nested binaries'
      );
      assert.ok(
        watchdog.includes('[string]$ExistingProcessName = ""') &&
          watchdog.includes('"node-daemon"') &&
          watchdog.includes('"wallet-rpc-daemon"'),
        'Find-OpenLoopbackPort must reuse active running Mintlayer daemon port'
      );
      assert.ok(
        watchdog.includes('$nodeAlive') && watchdog.includes('$walletAlive'),
        'Watchdog loop must actively monitor node-daemon and wallet-rpc-daemon liveness'
      );
      assert.ok(
        watchdog.includes('-Profile Private,Domain') &&
          !watchdog.includes('-Profile Private,Public'),
        'Windows Firewall rule must scope to Private,Domain (never Public)'
      );

      results.push({
        suite: 'P1-11 Hardened Windows 11 Watchdog & Auto-Updater PowerShell Scripts',
        detail:
          'Verified semver guard, GitHub HTTPS URL allowlist, anchored SHA-256 matching, Zip-Slip check, RPC quiesce + graceful shutdown, recursive bin lookup, port reuse, liveness loop, and Private,Domain firewall scope.',
      });
    }

    console.log('\n==================================================================');
    console.log('  ML-PoolOps Wave 1 Orchestrator Regression Suite: ALL PASSED');
    console.log('==================================================================');
    for (const r of results) {
      console.log(`  [PASS] ${r.suite}`);
      console.log(`         ${r.detail}`);
    }
    console.log('');
  } finally {
    await mockWallet.close();
    await mockNode.close();
    if (prevUserData === undefined) delete process.env.ML_POOLOPS_USER_DATA_DIR;
    else process.env.ML_POOLOPS_USER_DATA_DIR = prevUserData;
    if (prevDataRoot === undefined) delete process.env.ML_POOLOPS_DATA_ROOT;
    else process.env.ML_POOLOPS_DATA_ROOT = prevDataRoot;
    if (prevNodeRpc === undefined) delete process.env.MINTLAYER_NODE_RPC_URL;
    else process.env.MINTLAYER_NODE_RPC_URL = prevNodeRpc;
    if (prevWalletRpc === undefined) delete process.env.MINTLAYER_WALLET_RPC_URL;
    else process.env.MINTLAYER_WALLET_RPC_URL = prevWalletRpc;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

runWave1OrchestratorSuite().catch((err) => {
  console.error('\n[FAIL] Wave 1 orchestrator regression suite failed:', err);
  process.exit(1);
});
