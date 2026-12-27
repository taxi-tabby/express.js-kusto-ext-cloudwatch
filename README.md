# @expressjs-kusto/cloudwatch

Sends the log of an [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto) app to AWS CloudWatch Logs,
next to the console and log files or instead of them. No changes to framework core or to your `log` calls.

## Setup

Requires Node.js 22 or later and a version of `@expressjs-kusto/core` with `log.addOutput()` (later than 0.4.1).

```bash
npm install @expressjs-kusto/cloudwatch
```

```typescript
// src/app/extensions/cloudwatch.ts
import { cloudwatch } from '@expressjs-kusto/cloudwatch';

export default cloudwatch({
    group: process.env.CLOUDWATCH_LOG_GROUP,
    retentionDays: 30,
});
```

Then choose per environment where logs go:

```bash
# production
LOG_OUTPUTS=cloudwatch              # only CloudWatch
LOG_OUTPUTS=console,cloudwatch      # both

# development: the extension stays off and needs no AWS settings
LOG_OUTPUTS=console,file
```

Without `LOG_OUTPUTS`, everything is on: console, files and CloudWatch.

## Options

| Option | | Default |
|---|---|---|
| `group` | Log group. | required when the output is used |
| `stream` | Log stream. Servers may share one. | host name (the container id in Docker) |
| `region` | AWS region. | `AWS_REGION`, then the shared AWS config file |
| `level` | Least important level to send. | `LOG_FILE_LEVEL`, else `Info` |
| `createGroup` | Create the group if it does not exist. | `true` |
| `retentionDays` | Retention of a group created by this extension. An existing group is not changed. | never expires |
| `intervalMs` | How long to collect lines before sending them. | `1000` |
| `client` | Your own `CloudWatchLogsClient`, for custom credentials or an endpoint. | |

A wrong group, stream or retention refuses to boot.

## Credentials and permissions

Credentials come from the AWS SDK's default chain: environment variables, shared config and SSO, or the role of the ECS
task, EKS pod or EC2 instance. Do not put keys in the code.

| Permission | When |
|---|---|
| `logs:PutLogEvents` | always |
| `logs:CreateLogStream` | the stream does not exist yet |
| `logs:CreateLogGroup` | the group does not exist, unless `createGroup: false` |
| `logs:PutRetentionPolicy` | `retentionDays` is set and the group is created |

## What is sent

Each line is one JSON object with `timestamp`, `level`, `message` and the fields you logged, so CloudWatch Logs Insights
can query it. Sensitive keys are masked by the framework first.

```
fields @timestamp, level, message | filter level = "ERROR" | sort @timestamp desc
```

- **AWS cannot be reached or refuses access:** the lines are kept (up to 16 MB, then the oldest are dropped) and sent
  again with growing pauses. The problem is reported on stderr, not in the log. A line can arrive twice if only the
  answer was lost.
- **Lines from before the extension started** are sent too, down to the level in `LOG_FILE_LEVEL` (`Info` by default).
- **A line over 1 MB** is cut.
- **A line more than 14 days old, or 2 hours ahead,** is refused by CloudWatch. Check the server's clock.

## Shutdown

`app.stop()` sends the remaining lines, for at most 5 seconds. Install a `SIGTERM` handler, because without one the
process ends at once and the last second of logs is lost:

```typescript
// end of src/index.ts
process.on('SIGTERM', async () => {
    await app.drain();
    await app.stop();
    process.exit(0);
});
```

Lines that still could not be sent are written to stderr if neither the console nor a file has them.

## License

MIT
