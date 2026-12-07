import { afterEach, describe, expect, it } from 'vitest';
import * as net from 'node:net';
import { resolve } from 'node:path';
import type { PoolAssociationReceivedData, ReceiverErrorData, ReceiverFileReceivedData } from '../../../src';
import { DicomReceiver, storescu } from '../../../src';
import { createTempDir, dcmtkAvailable, getAvailablePort, removeTempDir, SAMPLES } from '../helpers';
import { killDcmtkProcessesOnPort, waitForDcmtkProcess, waitForNoDcmtkProcesses } from '../helpers/dcmtkProcesses';

const CONFIG_FILE = resolve(__dirname, '../../../src/data/storescp.cfg');
const POLL_MS = 100;
const SETTLE_TIMEOUT_MS = 20_000;

interface Seen {
    readonly received: string[];
    readonly files: string[];
    readonly errors: string[];
}

/**
 * Makes the next `count` port probes report `port`, the way two concurrent probes can be handed the same ephemeral
 * port by the OS (#59). Returns the function that restores the real `address()`.
 */
function forceProbedPort(port: number, count: number): () => void {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- only ever called with .call(this) or put back on the prototype
    const realAddress = net.Server.prototype.address;
    let forced = 0;
    net.Server.prototype.address = function (this: net.Server) {
        const addr = realAddress.call(this);
        if (forced < count && addr !== null && typeof addr === 'object') {
            forced++;
            return { ...addr, port };
        }
        return addr;
    };
    return () => {
        net.Server.prototype.address = realAddress;
    };
}

function record(receiver: DicomReceiver): Seen {
    const seen: Seen = { received: [], files: [], errors: [] };
    receiver.onAssociationReceived((d: PoolAssociationReceivedData) => seen.received.push(d.associationId));
    receiver.onFileReceived((d: ReceiverFileReceivedData) => seen.files.push(d.associationId));
    receiver.on('error', (d: ReceiverErrorData) => seen.errors.push(d.error.message));
    return seen;
}

async function waitUntil(check: () => boolean, timeoutMs = SETTLE_TIMEOUT_MS): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!check() && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, POLL_MS));
    }
    return check();
}

async function sendOne(port: number): Promise<boolean> {
    const sent = await storescu({ host: '127.0.0.1', port, calledAETitle: 'DCMRECV', files: [SAMPLES.OTHER_0002D], timeoutMs: 30_000 });
    return sent.ok;
}

describe.skipIf(!dcmtkAvailable)('DicomReceiver worker ports (#59)', () => {
    const cleanups: (() => Promise<void> | void)[] = [];

    afterEach(async () => {
        for (const cleanup of cleanups.reverse()) await cleanup();
        cleanups.length = 0;
    });

    async function startReceiver(minPoolSize: number, force?: { port: number; count: number }): Promise<{ receiver: DicomReceiver; seen: Seen; port: number }> {
        const storageDir = await createTempDir('recv-ports-');
        const port = await getAvailablePort();
        cleanups.push(() => removeTempDir(storageDir));
        const created = DicomReceiver.create({
            port,
            storageDir,
            minPoolSize,
            maxPoolSize: minPoolSize + 2,
            configFile: CONFIG_FILE,
            configProfile: 'Default',
        });
        if (!created.ok) throw created.error;
        const receiver = created.value;
        cleanups.push(() => receiver.stop());
        const seen = record(receiver);
        const restoreProbes = force === undefined ? undefined : forceProbedPort(force.port, force.count);
        try {
            const started = await receiver.start();
            if (!started.ok) throw started.error;
        } finally {
            restoreProbes?.();
        }
        return { receiver, seen, port };
    }

    it('never gives two workers the same port', async () => {
        const forcedPort = await getAvailablePort();
        cleanups.push(() => killDcmtkProcessesOnPort('dcmrecv', forcedPort));
        const { receiver, seen, port } = await startReceiver(2, { port: forcedPort, count: 2 });

        expect(receiver.poolStatus.total).toBe(2);
        for (let i = 0; i < 3; i++) expect(await sendOne(port)).toBe(true);
        expect(await waitUntil(() => seen.files.length === 3)).toBe(true);

        expect(seen.received).toHaveLength(3);
        expect(seen.received.every(id => id.startsWith('assoc-'))).toBe(true);
        expect(seen.files.every(id => id.startsWith('assoc-'))).toBe(true);
        expect(seen.errors).toEqual([]);

        await receiver.stop();
        expect(await waitForNoDcmtkProcesses('dcmrecv', forcedPort)).toEqual([]);
    });

    it('moves a worker off a port another process already holds', async () => {
        let foreignConnections = 0;
        const foreign = net.createServer(socket => {
            foreignConnections++;
            socket.destroy();
        });
        await new Promise<void>(res => foreign.listen(0, '0.0.0.0', () => res()));
        cleanups.push(() => new Promise<void>(res => foreign.close(() => res())));
        const address = foreign.address();
        if (address === null || typeof address === 'string') throw new Error('no foreign port');
        cleanups.push(() => killDcmtkProcessesOnPort('dcmrecv', address.port));

        const { receiver, seen, port } = await startReceiver(2, { port: address.port, count: 1 });

        expect(receiver.poolStatus.total).toBe(2);
        // Two at once, so both workers take one: a worker left on the foreign port would get one of them.
        expect(await Promise.all([sendOne(port), sendOne(port)])).toEqual([true, true]);
        expect(await waitUntil(() => seen.files.length === 2)).toBe(true);
        expect(seen.received.every(id => id.startsWith('assoc-'))).toBe(true);
        expect(foreignConnections).toBe(0);
    });

    it('replaces a worker whose dcmrecv dies', async () => {
        const doomedPort = await getAvailablePort();
        cleanups.push(() => killDcmtkProcessesOnPort('dcmrecv', doomedPort));
        const { receiver, seen, port } = await startReceiver(2, { port: doomedPort, count: 1 });
        expect(await waitForDcmtkProcess('dcmrecv', doomedPort)).toHaveLength(1);

        killDcmtkProcessesOnPort('dcmrecv', doomedPort);

        expect(await waitUntil(() => seen.errors.some(m => m.includes('exited unexpectedly')))).toBe(true);
        expect(await waitUntil(() => receiver.poolStatus.total === 2 && receiver.poolStatus.idle === 2)).toBe(true);
        for (let i = 0; i < 3; i++) expect(await sendOne(port)).toBe(true);
        expect(await waitUntil(() => seen.files.length === 3)).toBe(true);
        expect(seen.received.every(id => id.startsWith('assoc-'))).toBe(true);
    });
});
