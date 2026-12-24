import type { Clock } from './clock.ts';
import type { StackConfig } from './config.ts';
import { dynamodbProbe } from './probes/dynamodb.ts';
import { elasticmqProbe } from './probes/elasticmq.ts';
import { greenmailProbe, mailpitProbe } from './probes/mail-tls.ts';
import { oidcProbe } from './probes/oidc.ts';
import { opensearchProbe } from './probes/opensearch.ts';
import { postgresProbe } from './probes/postgres.ts';
import { s3Probe } from './probes/s3.ts';
import { bannerProbe, FTP_BANNER, SSH_BANNER } from './probes/tcp.ts';
import type { Probe } from './runner.ts';

/** Every stack probe, in the order of the WP-002 service table. */
export function stackProbes(config: StackConfig, now: Clock): Probe[] {
  const { host, ports } = config;
  return [
    postgresProbe(config),
    dynamodbProbe(config, now),
    opensearchProbe(config),
    s3Probe(config, now),
    elasticmqProbe(config, now),
    oidcProbe(config),
    mailpitProbe(host, ports.smtp, config.mailTlsCa),
    greenmailProbe(host, { imaps: ports.imaps, pop3s: ports.pop3s }, config.mailTlsCa),
    bannerProbe('sftp', host, ports.sftp, SSH_BANNER, 'SSH'),
    bannerProbe('ftp', host, ports.ftp, FTP_BANNER, 'FTP'),
  ];
}
