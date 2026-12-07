/**
 * DICOM receiver server wrapping the dcmrecv binary.
 *
 * Provides a type-safe, event-driven API for receiving DICOM objects
 * via C-STORE. Uses a static factory pattern because binary resolution
 * must happen before the constructor call.
 *
 * @module servers/Dcmrecv
 */

import { z } from 'zod';
import type { Result } from '../types';
import { ok, err } from '../types';
import { DcmtkProcess } from '../DcmtkProcess';
import type { DcmtkProcessConfig } from '../DcmtkProcess';
import { LineParser } from '../parsers/LineParser';
import { resolveBinary } from '../tools/_resolveBinary';
import { createValidationError } from '../tools/_toolError';
import { isSafePath, isValidAETitle } from '../patterns';
import { DcmrecvEvent, DCMRECV_PATTERNS, DCMRECV_FATAL_EVENTS, CANNOT_START_LISTENER_PATTERN } from '../events/dcmrecv';
import type {
    AssociationReceivedData,
    AssociationAcknowledgedData,
    CStoreRequestData,
    StoredFileData,
    RefusingAssociationData,
    CannotStartListenerData,
    FileReceivedData,
    AssociationCompleteData,
} from '../events/dcmrecv';
import { AssociationTracker } from './AssociationTracker';

// ---------------------------------------------------------------------------
// Event map type (for documentation — consumers see typed overloads on class)
// ---------------------------------------------------------------------------

/** Typed event map for the Dcmrecv server. */
interface DcmrecvEventMap {
    LISTENING: [];
    ASSOCIATION_RECEIVED: [AssociationReceivedData];
    ASSOCIATION_ACKNOWLEDGED: [AssociationAcknowledgedData];
    C_STORE_REQUEST: [CStoreRequestData];
    STORED_FILE: [StoredFileData];
    ASSOCIATION_RELEASE: [];
    ASSOCIATION_ABORTED: [];
    ECHO_REQUEST: [];
    CANNOT_START_LISTENER: [CannotStartListenerData];
    REFUSING_ASSOCIATION: [RefusingAssociationData];
    FILE_RECEIVED: [FileReceivedData];
    ASSOCIATION_COMPLETE: [AssociationCompleteData];
}

/**
 * dcmrecv prints its "listening" line before it binds the port, then prints the
 * bind failure straight after, so start() waits this long for that failure (#59).
 */
const BIND_SETTLE_MS = 200;

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** Subdirectory generation mode for received files. */
const SubdirectoryMode = {
    NONE: 'none',
    SERIES_DATE: 'series-date',
} as const;

type SubdirectoryModeValue = (typeof SubdirectoryMode)[keyof typeof SubdirectoryMode];

/** Filename generation mode for received files. */
const FilenameMode = {
    DEFAULT: 'default',
    UNIQUE: 'unique',
    SHORT_UNIQUE: 'short-unique',
    SYSTEM_TIME: 'system-time',
} as const;

type FilenameModeValue = (typeof FilenameMode)[keyof typeof FilenameMode];

/** Storage mode for received DICOM objects. */
const StorageMode = {
    NORMAL: 'normal',
    BIT_PRESERVING: 'bit-preserving',
    IGNORE: 'ignore',
} as const;

type StorageModeValue = (typeof StorageMode)[keyof typeof StorageMode];

/** Options for creating a Dcmrecv server instance. */
interface DcmrecvOptions {
    /** Port to listen on (required). */
    readonly port: number;
    /** Application Entity Title. */
    readonly aeTitle?: string | undefined;
    /** Output directory for received files. */
    readonly outputDirectory?: string | undefined;
    /** Path to an association negotiation configuration file. */
    readonly configFile?: string | undefined;
    /** Profile name within the configuration file. */
    readonly configProfile?: string | undefined;
    /** Subdirectory generation mode. */
    readonly subdirectory?: SubdirectoryModeValue | undefined;
    /** Filename generation mode. */
    readonly filenameMode?: FilenameModeValue | undefined;
    /** File extension for received files. */
    readonly filenameExtension?: string | undefined;
    /** Storage mode for received DICOM objects. */
    readonly storageMode?: StorageModeValue | undefined;
    /** ACSE timeout in seconds (passed to DCMTK as-is). */
    readonly acseTimeout?: number | undefined;
    /** DIMSE timeout in seconds (passed to DCMTK as-is). */
    readonly dimseTimeout?: number | undefined;
    /** Maximum PDU receive size. */
    readonly maxPdu?: number | undefined;
    /** Timeout for start() to resolve (milliseconds). */
    readonly startTimeoutMs?: number | undefined;
    /** Timeout for graceful drain during stop() (milliseconds). */
    readonly drainTimeoutMs?: number | undefined;
    /** AbortSignal for external cancellation. */
    readonly signal?: AbortSignal | undefined;
}

const DcmrecvOptionsSchema = z
    .object({
        port: z.number().int().min(1).max(65535),
        aeTitle: z.string().min(1).max(16).refine(isValidAETitle, { message: 'AE Title contains invalid characters' }).optional(),
        outputDirectory: z.string().min(1).refine(isSafePath, { message: 'path traversal detected in outputDirectory' }).optional(),
        configFile: z.string().min(1).refine(isSafePath, { message: 'path traversal detected in configFile' }).optional(),
        configProfile: z.string().min(1).optional(),
        subdirectory: z.enum(['none', 'series-date']).optional(),
        filenameMode: z.enum(['default', 'unique', 'short-unique', 'system-time']).optional(),
        filenameExtension: z.string().min(1).optional(),
        storageMode: z.enum(['normal', 'bit-preserving', 'ignore']).optional(),
        acseTimeout: z.number().int().positive().optional(),
        dimseTimeout: z.number().int().positive().optional(),
        maxPdu: z.number().int().min(4096).max(131072).optional(),
        startTimeoutMs: z.number().int().positive().optional(),
        drainTimeoutMs: z.number().int().positive().optional(),
        signal: z.instanceof(AbortSignal).optional(),
    })
    .strict();

// ---------------------------------------------------------------------------
// Argument builders (each <= 40 lines)
// ---------------------------------------------------------------------------

/** Builds the CLI arguments array from validated options. */
function buildArgs(options: DcmrecvOptions): string[] {
    const args: string[] = ['--verbose'];

    if (options.aeTitle !== undefined) {
        args.push('--aetitle', options.aeTitle);
    }
    if (options.outputDirectory !== undefined) {
        args.push('--output-directory', options.outputDirectory);
    }
    if (options.configFile !== undefined && options.configProfile !== undefined) {
        args.push('--config-file', options.configFile, options.configProfile);
    }

    addFilenameArgs(args, options);
    addStorageArgs(args, options);
    addNetworkArgs(args, options);

    args.push(String(options.port));
    return args;
}

/** Appends filename-related CLI flags. */
function addFilenameArgs(args: string[], options: DcmrecvOptions): void {
    if (options.subdirectory === 'series-date') {
        args.push('--sort-on-patientsname');
    }
    if (options.filenameMode === 'unique') {
        args.push('--unique-filenames');
    } else if (options.filenameMode === 'short-unique') {
        args.push('--short-unique-filenames');
    } else if (options.filenameMode === 'system-time') {
        args.push('--system-time-filenames');
    }
    if (options.filenameExtension !== undefined) {
        args.push('--filename-extension', options.filenameExtension);
    }
}

/** Appends storage-related CLI flags. */
function addStorageArgs(args: string[], options: DcmrecvOptions): void {
    if (options.storageMode === 'bit-preserving') {
        args.push('--bit-preserving');
    } else if (options.storageMode === 'ignore') {
        args.push('--ignore');
    }
}

/** Appends network-related CLI flags. */
function addNetworkArgs(args: string[], options: DcmrecvOptions): void {
    if (options.acseTimeout !== undefined) {
        args.push('--acse-timeout', String(options.acseTimeout));
    }
    if (options.dimseTimeout !== undefined) {
        args.push('--dimse-timeout', String(options.dimseTimeout));
    }
    if (options.maxPdu !== undefined) {
        args.push('--max-pdu', String(options.maxPdu));
    }
}

// ---------------------------------------------------------------------------
// Dcmrecv class
// ---------------------------------------------------------------------------

/**
 * DICOM receiver server wrapping the dcmrecv binary.
 *
 * Uses a static `create()` factory because binary resolution is fallible
 * and must complete before the constructor runs.
 *
 * Server-specific events (LISTENING, STORED_FILE, etc.) are emitted dynamically
 * via the LineParser. Use `onEvent()` for typed listeners on server events.
 *
 * @example
 * ```ts
 * const result = Dcmrecv.create({ port: 11112, outputDirectory: '/tmp/received' });
 * if (result.ok) {
 *     const server = result.value;
 *     server.onEvent('STORED_FILE', (data) => console.log('Stored:', data.filePath));
 *     const startResult = await server.start();
 * }
 * ```
 */
class Dcmrecv extends DcmtkProcess {
    private readonly parser: LineParser;
    private readonly tracker: AssociationTracker;
    private abortSignal: AbortSignal | undefined;
    private abortHandler: (() => void) | undefined;

    private constructor(config: DcmtkProcessConfig, parser: LineParser, signal?: AbortSignal) {
        super(config);
        this.parser = parser;
        this.tracker = new AssociationTracker();
        this.wireParser();
        this.wireTracker();
        if (signal !== undefined) {
            this.wireAbortSignal(signal);
        }
    }

    /**
     * Registers a typed listener for a dcmrecv-specific event.
     *
     * @param event - The event name from DcmrecvEventMap
     * @param listener - Callback receiving typed event data
     * @returns this for chaining
     */
    /** Disposes the server and its parser, preventing listener leaks. */
    [Symbol.dispose](): void {
        if (this.abortSignal !== undefined && this.abortHandler !== undefined) {
            this.abortSignal.removeEventListener('abort', this.abortHandler);
        }
        this.parser[Symbol.dispose]();
        super[Symbol.dispose]();
    }

    onEvent<K extends keyof DcmrecvEventMap>(event: K, listener: (...args: DcmrecvEventMap[K]) => void): this {
        return this.on(event as string, listener as never);
    }

    /**
     * Registers a listener for incoming associations.
     *
     * @param listener - Callback receiving association data
     * @returns this for chaining
     */
    onAssociationReceived(listener: (...args: DcmrecvEventMap['ASSOCIATION_RECEIVED']) => void): this {
        return this.onEvent('ASSOCIATION_RECEIVED', listener);
    }

    /**
     * Registers a listener for stored files.
     *
     * @param listener - Callback receiving stored file data
     * @returns this for chaining
     */
    onStoredFile(listener: (...args: DcmrecvEventMap['STORED_FILE']) => void): this {
        return this.onEvent('STORED_FILE', listener);
    }

    /**
     * Registers a listener for received files enriched with association context.
     *
     * @param listener - Callback receiving tracked file data
     * @returns this for chaining
     */
    onFileReceived(listener: (...args: DcmrecvEventMap['FILE_RECEIVED']) => void): this {
        return this.onEvent('FILE_RECEIVED', listener);
    }

    /**
     * Registers a listener for completed associations.
     *
     * @param listener - Callback receiving association summary
     * @returns this for chaining
     */
    onAssociationComplete(listener: (...args: DcmrecvEventMap['ASSOCIATION_COMPLETE']) => void): this {
        return this.onEvent('ASSOCIATION_COMPLETE', listener);
    }

    /**
     * Creates a new Dcmrecv server instance.
     *
     * @param options - Configuration options for the dcmrecv server
     * @returns A Result containing the server instance or a validation/resolution error
     */
    static create(options: DcmrecvOptions): Result<Dcmrecv> {
        const validation = DcmrecvOptionsSchema.safeParse(options);
        if (!validation.success) {
            return err(createValidationError('dcmrecv', validation.error));
        }

        const binaryResult = resolveBinary('dcmrecv');
        if (!binaryResult.ok) {
            return err(binaryResult.error);
        }

        const args = buildArgs(options);
        const parser = new LineParser();
        for (const pattern of DCMRECV_PATTERNS) {
            const addResult = parser.addPattern(pattern);
            if (!addResult.ok) {
                return err(addResult.error);
            }
        }

        const config: DcmtkProcessConfig = {
            binary: binaryResult.value,
            args,
            startTimeoutMs: options.startTimeoutMs,
            drainTimeoutMs: options.drainTimeoutMs,
            isStartedPredicate: line => /listening/i.test(line),
            isStartFailedPredicate: line => CANNOT_START_LISTENER_PATTERN.test(line),
            startSettleMs: BIND_SETTLE_MS,
        };

        return ok(new Dcmrecv(config, parser, options.signal));
    }

    /** Wires the line parser to the process output. */
    private wireParser(): void {
        this.on('line', ({ text }) => {
            this.parser.feed(text);
        });

        this.parser.on('match', ({ event, data }) => {
            if (DCMRECV_FATAL_EVENTS.has(event)) {
                this.emit('error', { error: new Error(`Fatal: ${event}`), fatal: true });
                void this.stop();
            }
            this.emit(event, data);
        });
    }

    /** Wires the AssociationTracker to server events. */
    private wireTracker(): void {
        this.onEvent('ASSOCIATION_RECEIVED', data => {
            this.tracker.beginAssociation(data);
        });

        this.onEvent('STORED_FILE', data => {
            const tracked = this.tracker.trackFile(data.filePath);
            this.emit(DcmrecvEvent.FILE_RECEIVED as string, tracked);
        });

        this.onEvent('ASSOCIATION_RELEASE', () => {
            const summary = this.tracker.endAssociation('release');
            if (summary !== undefined) {
                this.emit(DcmrecvEvent.ASSOCIATION_COMPLETE as string, summary);
            }
        });

        this.onEvent('ASSOCIATION_ABORTED', () => {
            const summary = this.tracker.endAssociation('abort');
            if (summary !== undefined) {
                this.emit(DcmrecvEvent.ASSOCIATION_COMPLETE as string, summary);
            }
        });
    }

    /** Wires an AbortSignal to stop the server. */
    private wireAbortSignal(signal: AbortSignal): void {
        if (signal.aborted) {
            void this.stop();
            return;
        }
        this.abortSignal = signal;
        this.abortHandler = (): void => {
            void this.stop();
        };
        signal.addEventListener('abort', this.abortHandler, { once: true });
    }
}

export { Dcmrecv, SubdirectoryMode, FilenameMode, StorageMode };
export type { DcmrecvOptions, DcmrecvEventMap, SubdirectoryModeValue, FilenameModeValue, StorageModeValue };
