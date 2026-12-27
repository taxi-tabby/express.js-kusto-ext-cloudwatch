import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';

type Failure = { status: number; type: string; message?: string };
export type Call = { action: string; input: any };

/** A local CloudWatch Logs endpoint, so the tests run the real AWS client and its wire format. */
export async function fakeCloudWatch() {
    const calls: Call[] = [];
    const groups = new Map<string, Set<string>>();
    const failures: Record<string, (Failure | undefined)[]> = {};
    const lost = new Set<string>();
    let rejected: object | undefined;

    const handle = (action: string, input: any): Failure | object => {
        const failure = failures[action]?.shift();
        if (failure) return failure;
        const streams = groups.get(input.logGroupName);
        const missing = { status: 400, type: 'ResourceNotFoundException' };
        const exists = { status: 400, type: 'ResourceAlreadyExistsException' };
        switch (action) {
            case 'CreateLogGroup':
                if (streams) return exists;
                groups.set(input.logGroupName, new Set());
                return {};
            case 'CreateLogStream':
                if (!streams) return missing;
                if (streams.has(input.logStreamName)) return exists;
                streams.add(input.logStreamName);
                return {};
            case 'PutRetentionPolicy':
                return streams ? {} : missing;
            case 'PutLogEvents':
                return streams?.has(input.logStreamName) ? { rejectedLogEventsInfo: rejected } : missing;
            default:
                return { status: 400, type: 'UnknownOperationException' };
        }
    };

    const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const action = String(req.headers['x-amz-target']).split('.')[1]!;
            const input = JSON.parse(Buffer.concat(chunks).toString());
            calls.push({ action, input });
            const answer = handle(action, input);
            if (lost.delete(action)) return req.socket.destroy();
            const failed = 'type' in answer ? (answer as Failure) : undefined;
            res.writeHead(failed?.status ?? 200, { 'content-type': 'application/x-amz-json-1.1' });
            res.end(JSON.stringify(failed ? { __type: failed.type, message: failed.message ?? failed.type } : answer));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    const newClient = (maxAttempts: number) =>
        new CloudWatchLogsClient({
            region: 'us-east-1',
            endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
            credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
            maxAttempts,
        });
    const client = newClient(1);
    return {
        client,
        newClient,
        /** Do the action, but close the connection instead of answering. */
        loseAnswer: (action: string) => void lost.add(action),
        calls,
        groups,
        actions: () => calls.map(({ action }) => action),
        messages: () =>
            calls
                .filter(({ action }) => action === 'PutLogEvents')
                .map(({ input }) => input.logEvents.map((event: any) => event.message)),
        fail: (action: string, ...list: (Failure | undefined)[]) => void (failures[action] = list),
        reject: (info: object) => void (rejected = info),
        close: () => {
            client.destroy();
            server.closeAllConnections();
            return new Promise((resolve) => server.close(resolve));
        },
    };
}
