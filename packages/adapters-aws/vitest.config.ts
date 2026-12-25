import { spurTestConfig } from '../../vitest.shared.ts';

const config = spurTestConfig({ coverageThreshold: 80 });

// Integration tests need Docker (Testcontainers); `pnpm test:int` runs them (vitest.int.config.ts).
// test/aws holds the opt-in real-account run (`test:aws`, Q-690).
// DynamoItemTable only talks to DynamoDB, so the TrackingStore suite against DynamoDB Local in
// test:int covers it rather than unit coverage. Likewise AwsS3ChannelClient only talks to S3: the
// s3 channel contract suites against the local S3 server cover it (s3-channel.int.test.ts).
export default {
  ...config,
  test: {
    ...config.test,
    exclude: [...(config.test?.exclude ?? []), 'test/**/*.int.test.ts', 'test/aws/**'],
    coverage: {
      ...config.test?.coverage,
      exclude: [
        ...(config.test?.coverage?.exclude ?? []),
        'src/dynamo-item-table.ts',
        'src/s3-channel-client.ts',
        'src/index.ts',
      ],
    },
  },
};
