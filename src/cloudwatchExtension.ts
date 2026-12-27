import { hostname } from 'node:os';
import type { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import type { CloudWatchOptions, KustoExtension, KustoLogEntry } from './types';

type Sdk = typeof import('@aws-sdk/client-cloudwatch-logs');

const NAME = 'cloudwatch';

// Limits of PutLogEvents. An event counts as its UTF-8 bytes plus 26.
const MAX_EVENTS = 10_000;
const MAX_BYTES = 1_048_576;
const EVENT_OVERHEAD_BYTES = 26;
const MAX_SPAN_MS = 24 * 60 * 60 * 1000;

const RETENTION_DAYS = [
    1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653,
];

/** Sending the same batch again cannot help after these. */
const PERMANENT_ERRORS = ['InvalidParameterException', 'SerializationException'];

const REPORT_INTERVAL_MS = 60_000;

const isError = (err: unknown, name: string): boolean => (err as Error | undefined)?.name === name;

/**
 * Create the extension: `export default cloudwatch({ group: '/my-app/web' })` in
 * `src/app/extensions/cloudwatch.ts`. Adds the log output `cloudwatch`, which `LOG_OUTPUTS` can select.
 */
export function cloudwatch(options: CloudWatchOptions): KustoExtension {
    return {
        name: '@expressjs-kusto/cloudwatch',
        async onInit({ log }) {
            if (!log.addOutput || !log.isOutputSelected) {
                throw new Error(
                    '@expressjs-kusto/cloudwatch needs a version of @expressjs-kusto/core with log.addOutput()',
                );
            }
            // Not selected by LOG_OUTPUTS: needs no settings and no credentials.
            if (!log.isOutputSelected(NAME)) return;

            // First, so that a wrong setting refuses to boot and the boot log goes to the console.
            const sender = new Sender(resolveTarget(options), options);
            log.addOutput({
                name: NAME,
                ...(options.level !== undefined && { level: options.level }),
                ...(options.intervalMs !== undefined && { intervalMs: options.intervalMs }),
                maxEntries: MAX_EVENTS,
                maxBytes: MAX_BYTES,
                entryOverheadBytes: EVENT_OVERHEAD_BYTES,
                maxEntryBytes: MAX_BYTES - EVENT_OVERHEAD_BYTES,
                send: (entries, signal) => sender.send(entries, signal),
            });
        },
    };
}

interface Target {
    group: string;
    stream: string;
    createGroup: boolean;
    retentionDays: number | undefined;
}

function resolveTarget({ group, stream, createGroup = true, retentionDays }: CloudWatchOptions): Target {
    const refuse = (text: string): never => {
        throw new Error(`@expressjs-kusto/cloudwatch: ${text}`);
    };
    if (!group) {
        return refuse(
            "'group' is not set. To run without CloudWatch, leave it out of LOG_OUTPUTS, for example LOG_OUTPUTS=console,file",
        );
    }
    if (group.length > 512 || !/^[-._/#A-Za-z0-9]+$/.test(group) || group.startsWith('aws/')) {
        return refuse(`'${group}' is not a valid log group name`);
    }
    const name = stream || hostname();
    if (name.length > 512 || /[:*]/.test(name)) return refuse(`'${name}' is not a valid log stream name`);
    if (retentionDays !== undefined && !RETENTION_DAYS.includes(retentionDays)) {
        return refuse(`retentionDays ${retentionDays} is not one of ${RETENTION_DAYS.join(', ')}`);
    }
    return { group, stream: name, createGroup, retentionDays };
}

class Sender {
    private sdk!: Sdk;
    private client!: CloudWatchLogsClient;
    /** Entries already written, in case the core sends their batch again because of a later part. */
    private readonly written = new WeakSet<KustoLogEntry>();
    private retentionPending = false;
    private readonly reportedAt = new Map<string, number>();

    constructor(
        private readonly target: Target,
        private readonly options: CloudWatchOptions,
    ) {}

    /** Loaded with the first batch, so a process that sends nothing does not pay for the AWS SDK. */
    private async connect(): Promise<void> {
        if (this.client) return;
        this.sdk = await import('@aws-sdk/client-cloudwatch-logs');
        const { client, region } = this.options;
        this.client = client ?? new this.sdk.CloudWatchLogsClient(region ? { region } : {});
    }

    /** The core calls this for one batch at a time, and again with the same batch if it rejects. */
    async send(entries: readonly KustoLogEntry[], signal: AbortSignal): Promise<void> {
        await this.connect();
        let refused: Error | undefined;
        for (const part of splitBySpan(entries.filter((entry) => !this.written.has(entry)))) {
            try {
                await this.put(part, signal);
                part.forEach((entry) => this.written.add(entry));
            } catch (err) {
                if (!PERMANENT_ERRORS.includes((err as Error)?.name)) throw err;
                refused = err as Error;
            }
        }
        if (this.retentionPending) await this.setRetention(signal);
        if (refused) throw Object.assign(refused, { retryable: false });
    }

    /** On stderr: a line in the framework log would come back here, and be refused again. */
    private report(problem: string, detail: string): void {
        const now = Date.now();
        if (now - (this.reportedAt.get(problem) ?? -Infinity) < REPORT_INTERVAL_MS) return;
        this.reportedAt.set(problem, now);
        process.stderr.write(`[cloudwatch] ${problem}: ${detail}\n`);
    }

    private async put(entries: readonly KustoLogEntry[], signal: AbortSignal): Promise<void> {
        const { group, stream } = this.target;
        const write = () =>
            this.client.send(
                new this.sdk.PutLogEventsCommand({
                    logGroupName: group,
                    logStreamName: stream,
                    logEvents: entries.map(({ time, line }) => ({ timestamp: time, message: line })),
                }),
                { abortSignal: signal },
            );
        // Writing first means an existing group and stream need no permission to create them.
        const { rejectedLogEventsInfo } = await write().catch(async (err) => {
            if (!isError(err, 'ResourceNotFoundException')) throw err;
            await this.createStream(signal);
            return write();
        });
        if (rejectedLogEventsInfo) {
            this.report('log lines refused as too old or too new', JSON.stringify(rejectedLogEventsInfo));
        }
    }

    private async createStream(signal: AbortSignal): Promise<void> {
        const { group, stream, createGroup } = this.target;
        const create = () =>
            this.client
                .send(new this.sdk.CreateLogStreamCommand({ logGroupName: group, logStreamName: stream }), {
                    abortSignal: signal,
                })
                .catch(ignoreExisting);
        try {
            await create();
        } catch (err) {
            if (!isError(err, 'ResourceNotFoundException')) throw err;
            if (!createGroup) throw new Error(`log group '${group}' does not exist`);
            await this.createGroup(signal);
            await create();
        }
    }

    private async createGroup(signal: AbortSignal): Promise<void> {
        try {
            await this.client.send(new this.sdk.CreateLogGroupCommand({ logGroupName: this.target.group }), {
                abortSignal: signal,
            });
        } catch (err) {
            ignoreExisting(err);
            // On a second attempt the group is most likely ours: the answer to the first one was lost.
            if (((err as { $metadata?: { attempts?: number } }).$metadata?.attempts ?? 1) === 1) return;
        }
        this.retentionPending = this.target.retentionDays !== undefined;
    }

    /** Failing is no reason to hold back the log. The next batch tries again. */
    private async setRetention(signal: AbortSignal): Promise<void> {
        const { group, retentionDays } = this.target;
        try {
            await this.client.send(
                new this.sdk.PutRetentionPolicyCommand({ logGroupName: group, retentionInDays: retentionDays }),
                { abortSignal: signal },
            );
            this.retentionPending = false;
        } catch (err) {
            const { name, message } = err as Error;
            this.report(`could not set the retention of log group '${group}'`, `${name}: ${message}`);
        }
    }
}

/** Another server may create the group or stream at the same moment. */
function ignoreExisting(err: unknown): void {
    if (!isError(err, 'ResourceAlreadyExistsException')) throw err;
}

/** PutLogEvents wants events in time order, at most 24 hours apart. */
function splitBySpan(entries: readonly KustoLogEntry[]): KustoLogEntry[][] {
    const batches: KustoLogEntry[][] = [];
    for (const entry of [...entries].sort((a, b) => a.time - b.time)) {
        const batch = batches.at(-1);
        if (batch && entry.time - batch[0]!.time <= MAX_SPAN_MS) batch.push(entry);
        else batches.push([entry]);
    }
    return batches;
}
