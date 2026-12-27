import type { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';

/**
 * Minimal structural mirror of the Express.js-Kusto core contracts this package uses
 * (`@lib/extensions/extensionTypes`, `@ext/leveledLogger`). The core validates extensions
 * structurally, so the package does not depend on the core.
 */

/** One log line (mirror of core `LogEntry`). */
export interface KustoLogEntry {
    readonly time: number;
    readonly level: string;
    /** One line of JSON with sensitive values masked. */
    readonly line: string;
}

/** Mirror of the core `LogOutputOptions`. */
export interface KustoLogOutput {
    name: string;
    level?: any;
    send(entries: readonly KustoLogEntry[], signal: AbortSignal): Promise<void>;
    maxEntries?: number;
    maxBytes?: number;
    entryOverheadBytes?: number;
    maxEntryBytes?: number;
    maxQueuedBytes?: number;
    intervalMs?: number;
}

/** The part of the framework log this package needs. Older cores have neither. */
export interface KustoLog {
    addOutput?(output: KustoLogOutput): boolean;
    isOutputSelected?(name: string): boolean;
}

export interface KustoExtension {
    name: string;
    onInit(ctx: { log: KustoLog }): Promise<void>;
}

/** Days CloudWatch Logs accepts as a retention period. */
export type RetentionDays =
    | 1 | 3 | 5 | 7 | 14 | 30 | 60 | 90 | 120 | 150 | 180 | 365 | 400 | 545
    | 731 | 1096 | 1827 | 2192 | 2557 | 2922 | 3288 | 3653;

export interface CloudWatchOptions {
    /** Log group. Required when the output is used; may be `undefined` where `LOG_OUTPUTS` leaves it out. */
    group: string | undefined;
    /** Log stream. Default: the host name, which is the container id in Docker. */
    stream?: string | undefined;
    /** AWS region. Default: `AWS_REGION`, then the shared AWS config file. */
    region?: string | undefined;
    /** Least important level to send. Default: `LOG_FILE_LEVEL`, else `Info`. */
    level?: string | undefined;
    /** Create the group when it does not exist. Default: true. The stream is always created. */
    createGroup?: boolean | undefined;
    /** Retention of a group this extension creates. An existing group is not changed. Default: never expires. */
    retentionDays?: RetentionDays | undefined;
    /** How long to collect lines before sending them. Default: 1000. */
    intervalMs?: number | undefined;
    /** Your own client, for custom credentials or an endpoint. `region` is then ignored. */
    client?: CloudWatchLogsClient | undefined;
}
