# @expressjs-kusto/cloudwatch

Sends the log of an [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto) app to AWS CloudWatch Logs,
next to the console and log files or instead of them. No changes to framework core or to your `log` calls.

```typescript
log.Warn('payment is late', { orderId: 42 });
```

```json
{"timestamp":"2026-12-27 17:08:01.762","level":"WARN","message":"payment is late","orderId":42}
```

## Setup

Requires an Express.js-Kusto project with `@expressjs-kusto/core` 0.5.0 or later, and Node.js 22 or later.

```bash
npm install @expressjs-kusto/cloudwatch
```

### 1. Activate the extension

```typescript
// src/app/extensions/cloudwatch.ts
import { cloudwatch } from '@expressjs-kusto/cloudwatch';

export default cloudwatch({
    group: process.env.CLOUDWATCH_LOG_GROUP,
    retentionDays: 30,
});
```

### 2. Choose where logs go

In development, leave CloudWatch out. The extension then stays off and needs no AWS settings:

```bash
# .env on your computer
LOG_OUTPUTS=console,file
```

On the server, name it:

```bash
LOG_OUTPUTS=console,cloudwatch      # or only: LOG_OUTPUTS=cloudwatch
CLOUDWATCH_LOG_GROUP=/my-app/web
AWS_REGION=ap-northeast-2
```

**Without `LOG_OUTPUTS` everything is on:** console, files and CloudWatch, also on your computer.

### 3. Allow it to write

Attach this policy to the role the server runs with. Replace the region, the account id and the group:

```json
{
    "Version": "2012-10-17",
    "Statement": [
        {
            "Effect": "Allow",
            "Action": [
                "logs:PutLogEvents",
                "logs:CreateLogStream",
                "logs:CreateLogGroup",
                "logs:PutRetentionPolicy"
            ],
            "Resource": [
                "arn:aws:logs:ap-northeast-2:123456789012:log-group:/my-app/web",
                "arn:aws:logs:ap-northeast-2:123456789012:log-group:/my-app/web:*"
            ]
        }
    ]
}
```

Which role that is depends on [where the server runs](#where-the-server-runs). If you create the group yourself, you can
[leave some of these out](#permissions).

### 4. Send the last lines when the server stops

Without a clean end about the last second of logs is lost. With core 0.7.0 or later there is nothing to add if your
`src/index.ts` calls `app.shutdown()` when it gets a stop signal, as in every project created since then: it sends the
remaining lines last. In development (`NODE_ENV=development`) that file ends at once instead.

If `src/index.ts` was made by an older version, replace its shutdown function, or add
[the current one](https://github.com/taxi-tabby/express.js-kusto/blob/main/docs/01-core-architecture.md#서버-수명-keep-alive-와-종료-드레인). With core 0.6 or earlier add this to the end of the file:

```typescript
async function shutdown(): Promise<void> {
    await app.drain(); // running requests, at most 25 seconds (SHUTDOWN_DRAIN_MS)
    await app.stop(); // the remaining lines, at most 5 seconds
    process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
```

Have only one such function. If your project already handles `SIGTERM`, keep that one. All it needs for the log is
`await app.stop()` before `process.exit()`.

### 5. Look at the log

Start the server. The group and the stream appear with the first lines, about a second later. Open the group in the AWS
console under CloudWatch, Log groups, or follow it with the AWS CLI:

```bash
aws logs tail /my-app/web --follow
```

Nothing there? See [Troubleshooting](#troubleshooting).

## Options

| Option | | Default |
|---|---|---|
| `group` | Log group. | required when the output is used |
| `stream` | Log stream. Servers may share one. | host name (the container id in Docker) |
| `region` | AWS region. | `AWS_REGION`, then the shared AWS config file |
| `level` | Least important level to send: `'Error'`, `'Warn'`, `'Info'`, `'Debug'` or `'Silly'`, spelled like this. | `LOG_FILE_LEVEL`, else `Info` |
| `createGroup` | Create the group if it does not exist. The stream is always created. | `true` |
| `retentionDays` | Retention of a group created by this extension, in days: one of the [periods CloudWatch knows](https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_PutRetentionPolicy.html), such as 7, 30 or 365. An existing group is not changed. | never expires |
| `intervalMs` | How long to collect lines before sending them. | `1000` |
| `client` | Your own `CloudWatchLogsClient`. `region` is then ignored. | |

A wrong group, stream, level, retention or interval refuses to boot, with a message that says what is wrong.

These settings of the framework matter here too:

| Environment variable | |
|---|---|
| `LOG_OUTPUTS` | Where logs go: `console`, `file`, `cloudwatch`, separated by commas, or `none`. |
| `LOG_FILE_LEVEL` | Level of the log files, and of CloudWatch unless you set `level`. |
| `LOG_REDACT_KEYS` | Further keys whose values are masked, separated by commas. |

`LOG_LEVEL` is only for the console.

### Your own client

For another endpoint, a proxy or credentials of your own, install `@aws-sdk/client-cloudwatch-logs` in your project and
pass a client:

```typescript
// src/app/extensions/cloudwatch.ts
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { cloudwatch } from '@expressjs-kusto/cloudwatch';

export default cloudwatch({
    group: process.env.CLOUDWATCH_LOG_GROUP,
    client: new CloudWatchLogsClient({
        region: 'ap-northeast-2',
        endpoint: 'https://logs.example.internal',
    }),
});
```

## Where the server runs

Credentials come from the
[default chain of the AWS SDK](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html):
environment variables, the shared config files and SSO, or the role of the ECS task, EKS pod or EC2 instance. Do not put
keys in the code.

### ECS

The policy belongs to the **task role** (`taskRoleArn`), not to the execution role. The parts of the task definition that
matter:

```json
{
    "taskRoleArn": "arn:aws:iam::123456789012:role/my-app-task",
    "containerDefinitions": [
        {
            "name": "web",
            "stopTimeout": 60,
            "environment": [
                { "name": "LOG_OUTPUTS", "value": "cloudwatch" },
                { "name": "CLOUDWATCH_LOG_GROUP", "value": "/my-app/web" },
                { "name": "AWS_REGION", "value": "ap-northeast-2" }
            ]
        }
    ]
}
```

- **`stopTimeout`** is how long ECS waits after `SIGTERM` before it kills the container. Its default of 30 seconds is
  just what `shutdown` may take, so set it higher, or lower `SHUTDOWN_DRAIN_MS`.
- **If the container also has the `awslogs` driver,** use `LOG_OUTPUTS=cloudwatch`, or every line is stored twice. Keep
  the driver: it catches stderr, where [problems with sending](#when-something-goes-wrong) are reported.

### EC2

Attach a role with the policy to the instance, and put the three variables of [step 2](#2-choose-where-logs-go) into the
server's `.env`.

If the app runs in a container on the instance and finds no credentials, raise the
[hop limit of the instance metadata](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-options.html)
to 2.

### Your computer

To try it once, sign in with the AWS CLI and name your profile in `.env`. The region comes from the profile:

```bash
LOG_OUTPUTS=console,cloudwatch
CLOUDWATCH_LOG_GROUP=/my-app/dev
AWS_PROFILE=my-profile
```

## Permissions

| Permission | When |
|---|---|
| `logs:PutLogEvents` | always |
| `logs:CreateLogStream` | the stream does not exist yet |
| `logs:CreateLogGroup` | the group does not exist, unless `createGroup: false` |
| `logs:PutRetentionPolicy` | `retentionDays` is set and the group is created |

The extension writes first and creates only what turns out to be missing. So with a group from Terraform or the console,
the first two are enough. Set `createGroup: false` to make sure that a misspelled name does not create a second group.

## What is sent

Each line is one JSON object with `timestamp`, `level`, `message` and the fields you logged, in development too. The
framework masks the values of sensitive keys such as `password` or `token` first.

In CloudWatch Logs Insights you can query all of it:

```
fields @timestamp, level, message, orderId
| filter level = "ERROR"
| sort @timestamp desc
| limit 50
```

Levels are in capitals there. Use `@timestamp` for the time: `timestamp` is the server's local time, without its zone.

- **Lines from before the extension started** are sent too, down to the level in `LOG_FILE_LEVEL` (`Info` by default).
- **A line over 1 MB** is cut and is then no longer valid JSON.
- **A line more than 14 days old, older than the group's retention, or 2 hours ahead** is refused by CloudWatch. Check the
  server's clock.

## When something goes wrong

Your app is not affected: a log call never waits for AWS and never throws because of it.

- **AWS cannot be reached or refuses access:** the lines are kept, up to 16 MB, and sent again with pauses that grow to 30
  seconds. Beyond 16 MB the oldest are dropped. When it works again, everything kept is sent.
- **Only the answer of AWS was lost:** the lines are sent again, so they can appear twice.
- **CloudWatch calls the request itself invalid:** that batch is dropped, because sending it again would not help.
- **Only the retention cannot be set:** the log is sent anyway, and the retention is tried again with the next lines.
- **The server stops before everything is sent:** the lines are written to stderr. If the console or a file has them too,
  only their number is.

Such problems are reported on **stderr**, in lines that begin with `[logger]` or `[cloudwatch]`. They are not in the log
itself, because it could not be sent either.

## Troubleshooting

| Message | What to do |
|---|---|
| `'group' is not set` | Set `CLOUDWATCH_LOG_GROUP`, or leave `cloudwatch` out of `LOG_OUTPUTS`. |
| `needs a version of @expressjs-kusto/core with log.addOutput()` | Update the core to 0.5.0 or later. |
| `Unknown log level 'info'` | Write `level` with a capital: `'Info'`. |
| `LOG_OUTPUTS: 'cloudwatch' not connected` | The file from [step 1](#1-activate-the-extension) is missing or was refused. The error is in the log. If another name stands there, it is misspelled in `LOG_OUTPUTS`. |
| `CredentialsProviderError: Could not load credentials from any providers` | The server has no role or keys. See [Where the server runs](#where-the-server-runs). |
| `Region is missing` | Set `AWS_REGION` or `region`. |
| `AccessDeniedException` | The message names the missing permission. On ECS, check that the policy is on the task role. Also compare the region, account id and group in the policy. |
| `log group '…' does not exist` | With `createGroup: false` you create the group yourself. Check its name and the region. |
| `'C:/Program Files/Git/my-app/web' is not a valid log group name` | Git Bash on Windows takes a name that begins with `/` for a path. Put the variable into `.env`, or set `MSYS_NO_PATHCONV=1`. |

**No message, but no lines either?**

- `LOG_OUTPUTS` leaves `cloudwatch` out. `Extensions registered: @expressjs-kusto/cloudwatch` appears in the log in either
  case.
- The lines are less important than `level`. `Debug` is not sent by default.
- You are looking at another region in the AWS console.

**The last lines are missing after a restart?** [Step 4](#4-send-the-last-lines-when-the-server-stops) is missing, or the
platform kills the process before `shutdown` is done.

## Development

```bash
npm install
npm test
npm run typecheck
npm run build
```

The tests run the real AWS client against a local server. They need no AWS account and send nothing to AWS.

## Related

- [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto), the framework
- [@expressjs-kusto/metrics](https://github.com/taxi-tabby/express.js-kusto-ext-metrics), metrics for Prometheus

## License

MIT
