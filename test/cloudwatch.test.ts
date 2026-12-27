import { hostname } from 'node:os';
import { cloudwatch, type CloudWatchOptions, type KustoLogEntry, type KustoLogOutput } from '../src';
import { fakeCloudWatch } from './fakeCloudWatch';

let aws: Awaited<ReturnType<typeof fakeCloudWatch>>;
beforeEach(async () => {
    aws = await fakeCloudWatch();
});
afterEach(() => {
    jest.restoreAllMocks();
    return aws.close();
});

const HOUR = 3_600_000;
const entry = (line: string, time = 1000): KustoLogEntry => ({ time, level: 'Info', line });
const signal = () => new AbortController().signal;

async function activate(options: Partial<CloudWatchOptions> = {}, selected = true) {
    const problems: string[] = [];
    jest.spyOn(process.stderr, 'write').mockImplementation((text) => problems.push(String(text)) > 0);
    let output: KustoLogOutput | undefined;
    await cloudwatch({ group: '/app/web', stream: 's1', client: aws.client, ...options }).onInit({
        log: {
            isOutputSelected: () => selected,
            addOutput: (added) => {
                output = added;
                return true;
            },
        },
    });
    return { output: output!, problems, send: (...entries: KustoLogEntry[]) => output!.send(entries, signal()) };
}

describe('sending', () => {
    it('writes to an existing group and stream without trying to create them', async () => {
        aws.groups.set('/app/web', new Set(['s1']));
        const { send } = await activate();
        await send(entry('a', 1), entry('b', 2));
        expect(aws.calls).toEqual([
            {
                action: 'PutLogEvents',
                input: {
                    logGroupName: '/app/web',
                    logStreamName: 's1',
                    logEvents: [
                        { timestamp: 1, message: 'a' },
                        { timestamp: 2, message: 'b' },
                    ],
                },
            },
        ]);
    });

    it('creates only the stream when the group exists, and leaves its retention alone', async () => {
        aws.groups.set('/app/web', new Set());
        const { send } = await activate({ retentionDays: 30 });
        await send(entry('a'));
        expect(aws.actions()).toEqual(['PutLogEvents', 'CreateLogStream', 'PutLogEvents']);
    });

    it('creates the group with its retention', async () => {
        const { send } = await activate({ retentionDays: 30 });
        await send(entry('a'));
        expect(aws.calls.find(({ action }) => action === 'PutRetentionPolicy')!.input).toEqual({
            logGroupName: '/app/web',
            retentionInDays: 30,
        });
        expect(aws.groups.get('/app/web')).toEqual(new Set(['s1']));
        expect(aws.messages().at(-1)).toEqual(['a']);
    });

    it('works when another server creates the group and stream at the same time', async () => {
        const { send } = await activate({ retentionDays: 30 });
        aws.fail('CreateLogStream', { status: 400, type: 'ResourceNotFoundException' });
        aws.fail('CreateLogGroup', { status: 400, type: 'ResourceAlreadyExistsException' });
        aws.groups.set('/app/web', new Set());
        await send(entry('a'));
        expect(aws.actions()).not.toContain('PutRetentionPolicy');
        expect(aws.messages().at(-1)).toEqual(['a']);
    });

    it('keeps sending when only the retention cannot be set, and tries it again', async () => {
        const denied = { status: 400, type: 'AccessDeniedException' };
        const { send, problems } = await activate({ retentionDays: 30 });
        aws.fail('PutRetentionPolicy', denied, denied);
        await send(entry('a'));
        expect(aws.messages().at(-1)).toEqual(['a']);
        await send(entry('b'));
        await send(entry('c'));
        await send(entry('d'));
        expect(aws.actions().filter((action) => action === 'PutRetentionPolicy')).toHaveLength(3);
        expect(problems).toEqual([expect.stringContaining('retention')]);
    });

    it('sets the retention when the answer to its own CreateLogGroup was lost', async () => {
        const client = aws.newClient(2);
        const { send } = await activate({ retentionDays: 30, client });
        aws.loseAnswer('CreateLogGroup');
        await send(entry('a'));
        client.destroy();
        expect(aws.actions().filter((action) => action === 'CreateLogGroup')).toHaveLength(2);
        expect(aws.actions()).toContain('PutRetentionPolicy');
    });

    it('does not create the group with createGroup: false', async () => {
        const { send } = await activate({ createGroup: false });
        await expect(send(entry('a'))).rejects.toThrow(/\/app\/web/);
        expect(aws.actions()).not.toContain('CreateLogGroup');
    });

    it('sorts by time and splits batches that span more than 24 hours', async () => {
        aws.groups.set('/app/web', new Set(['s1']));
        const { send } = await activate();
        await send(entry('late', 25 * HOUR), entry('b', 2), entry('a', 1), entry('edge', 24 * HOUR + 1));
        expect(aws.messages()).toEqual([['a', 'b', 'edge'], ['late']]);
    });

    it('does not send a delivered part again when a later part fails', async () => {
        aws.groups.set('/app/web', new Set(['s1']));
        const { send } = await activate();
        const lines = [entry('old', 1), entry('new', 25 * HOUR)];
        aws.fail('PutLogEvents', undefined, { status: 503, type: 'ServiceUnavailableException' });
        await expect(send(...lines)).rejects.toThrow();
        await send(...lines);
        expect(aws.messages()).toEqual([['old'], ['new'], ['new']]);
    });

    it('still sends the other parts when one can never be accepted', async () => {
        aws.groups.set('/app/web', new Set(['s1']));
        const { send } = await activate();
        aws.fail('PutLogEvents', { status: 400, type: 'InvalidParameterException' });
        const error = await send(entry('old', 1), entry('new', 25 * HOUR)).catch((err) => err);
        expect(error.retryable).toBe(false);
        expect(aws.messages()).toEqual([['old'], ['new']]);
    });

    // Not through the framework log: that line would be sent, and refused, as well.
    it('reports refused lines on stderr, not once per batch', async () => {
        aws.groups.set('/app/web', new Set(['s1']));
        aws.reject({ tooOldLogEventEndIndex: 1 });
        const { send, problems } = await activate();
        await send(entry('a'), entry('b'));
        await send(entry('c'));
        expect(problems).toEqual([expect.stringContaining('tooOldLogEventEndIndex')]);
    });

    it.each([
        ['InvalidParameterException', 400, false],
        ['ServiceUnavailableException', 500, undefined],
        ['AccessDeniedException', 400, undefined],
    ])('%s: retryable is %s', async (type, status, retryable) => {
        aws.groups.set('/app/web', new Set(['s1']));
        const { send } = await activate();
        aws.fail('PutLogEvents', { status, type });
        const error = await send(entry('a')).catch((err) => err);
        expect(error.name).toBe(type);
        expect(error.retryable).toBe(retryable);
    });

    it('stops when the signal is aborted', async () => {
        const { output } = await activate();
        await expect(output.send([entry('a')], AbortSignal.abort())).rejects.toThrow();
        expect(aws.messages()).toEqual([]);
    });
});

describe('activation', () => {
    it('stays within the limits of PutLogEvents', async () => {
        const { output } = await activate({ level: 'Warn', intervalMs: 5 });
        expect(output).toMatchObject({
            name: 'cloudwatch',
            level: 'Warn',
            intervalMs: 5,
            maxEntries: 10_000,
            maxBytes: 1_048_576,
            entryOverheadBytes: 26,
        });
        expect(output.maxEntryBytes! + 26).toBeLessThanOrEqual(1_048_576);
    });

    it('uses the host name as the default stream', async () => {
        const { send } = await activate({ stream: undefined });
        await send(entry('a'));
        expect([...aws.groups.get('/app/web')!]).toEqual([hostname()]);
    });

    it('checks nothing where LOG_OUTPUTS leaves it out', async () => {
        expect((await activate({ group: undefined }, false)).output).toBeUndefined();
    });

    it.each([
        [{ group: undefined }, /group.*LOG_OUTPUTS/s],
        [{ group: 'bad name' }, /bad name/],
        [{ group: 'aws/app' }, /aws\/app/],
        [{ stream: 'a:b' }, /a:b/],
        [{ retentionDays: 31 as 30 }, /31/],
    ])('refuses %j', async (options, message) => {
        const addOutput = jest.fn();
        const log = { isOutputSelected: () => true, addOutput };
        await expect(
            cloudwatch({ group: 'g', client: aws.client, ...options }).onInit({ log }),
        ).rejects.toThrow(message);
        expect(addOutput).not.toHaveBeenCalled();
    });

    it('tells which core it needs when the log has no addOutput', async () => {
        await expect(
            cloudwatch({ group: 'g' }).onInit({ log: {} }),
        ).rejects.toThrow(/@expressjs-kusto\/core/);
    });
});
