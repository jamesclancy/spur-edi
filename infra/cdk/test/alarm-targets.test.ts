import type { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { DUMMY_ACCOUNTS, ENVIRONMENT_NAMES, synthEnvironment } from './synth.ts';

type Props = Record<string, unknown>;
type Dimension = { Name: string; Value: unknown };

/** A resource name an alarm or the dashboard watches: dimension name, value, and where. */
interface Target {
  readonly dimension: string;
  readonly value: unknown;
  readonly where: string;
}

const propsOf = (template: Template, type: string): Props[] =>
  Object.values(template.findResources(type) as Record<string, { Properties: Props }>).map(
    (r) => r.Properties,
  );

/** A template string value; references in it (the region, the partition) become `<ref>`. */
function render(value: unknown): string {
  if (typeof value === 'string') return value;
  const join = (value as { 'Fn::Join'?: [string, unknown[]] })['Fn::Join'];
  if (join !== undefined) return join[1].map(render).join(join[0]);
  return '<ref>';
}

/** Every dimension of every alarm, plain or inside a metric math query. */
function alarmTargets(template: Template): Target[] {
  const out: Target[] = [];
  for (const props of propsOf(template, 'AWS::CloudWatch::Alarm')) {
    const where = String(props.AlarmName);
    const lists = [
      props.Dimensions as Dimension[] | undefined,
      ...((props.Metrics ?? []) as { MetricStat?: { Metric: { Dimensions?: Dimension[] } } }[]).map(
        (m) => m.MetricStat?.Metric.Dimensions,
      ),
    ];
    for (const d of lists.flatMap((l) => l ?? []))
      out.push({ dimension: d.Name, value: d.Value, where });
  }
  return out;
}

/** Every dimension of every dashboard metric, and every log group its queries read. */
function dashboardTargets(template: Template): { targets: Target[]; logGroups: string[] } {
  const targets: Target[] = [];
  const logGroups: string[] = [];
  for (const props of propsOf(template, 'AWS::CloudWatch::Dashboard')) {
    const body = JSON.parse(render(props.DashboardBody)) as {
      widgets: {
        type: string;
        properties: { title?: string; metrics?: unknown[][]; query?: string };
      }[];
    };
    for (const widget of body.widgets) {
      const where = `dashboard: ${widget.properties.title}`;
      for (const metric of widget.properties.metrics ?? []) {
        // [namespace, name, dim1, value1, dim2, value2, ..., {options}]
        const parts = metric.filter((p): p is string => typeof p === 'string');
        for (let i = 2; i + 1 < parts.length; i += 2) {
          targets.push({ dimension: parts[i] as string, value: parts[i + 1], where });
        }
      }
      for (const [, group] of (widget.properties.query ?? '').matchAll(/SOURCE '([^']+)'/g)) {
        logGroups.push(group as string);
      }
    }
  }
  return { targets, logGroups };
}

describe.each(ENVIRONMENT_NAMES)('alarm and dashboard targets (%s)', (env) => {
  const result = () => synthEnvironment(env);
  const all = (type: string) => Object.values(result().templates).flatMap((t) => propsOf(t, type));

  /** What the synthesized stacks create, by the dimension that names it. */
  const created = (): Record<string, Set<unknown>> => {
    const tables = all('AWS::DynamoDB::Table');
    const schedules = all('AWS::Scheduler::Schedule');
    return {
      QueueName: new Set(all('AWS::SQS::Queue').map((q) => q.QueueName)),
      FunctionName: new Set(all('AWS::Lambda::Function').map((f) => f.FunctionName)),
      TableName: new Set(tables.map((t) => t.TableName)),
      GlobalSecondaryIndexName: new Set(
        tables.flatMap((t) =>
          ((t.GlobalSecondaryIndexes ?? []) as { IndexName: string }[]).map((i) => i.IndexName),
        ),
      ),
      DomainName: new Set(all('AWS::OpenSearchService::Domain').map((d) => d.DomainName)),
      ClientId: new Set([DUMMY_ACCOUNTS[env]]),
      DBClusterIdentifier: new Set(all('AWS::RDS::DBCluster').map((c) => c.DBClusterIdentifier)),
      RuleName: new Set(all('AWS::Events::Rule').map((r) => r.Name)),
      // `default` holds the schedules created without a group (housekeeping).
      ScheduleGroup: new Set([
        ...all('AWS::Scheduler::ScheduleGroup').map((g) => g.Name),
        ...(schedules.some((s) => s.GroupName === undefined) ? ['default'] : []),
      ]),
    };
  };

  it('section 16 AC1 AC6 every resource an alarm or the dashboard watches exists in the synthesized app', () => {
    const observability = result().templates.observability;
    const known = created();
    const { targets, logGroups } = dashboardTargets(observability);
    const watched = [...alarmTargets(observability), ...targets];
    expect(watched.length).toBeGreaterThan(50);
    const missing = watched
      .filter((t) => known[t.dimension]?.has(t.value) !== true)
      .map((t) => `${t.where}: ${t.dimension}=${JSON.stringify(t.value)}`);
    expect([...new Set(missing)]).toEqual([]);
    const groups = new Set(all('AWS::Logs::LogGroup').map((g) => g.LogGroupName));
    expect(logGroups.length).toBeGreaterThan(0);
    for (const group of logGroups)
      expect({ group, exists: groups.has(group) }).toEqual({ group, exists: true });
  });

  it('section 16 AC6 the dashboard shows Lambda health for every function the app names', () => {
    const named = all('AWS::Lambda::Function')
      .map((f) => f.FunctionName)
      .filter((n): n is string => typeof n === 'string')
      .sort();
    const shown = new Set(
      dashboardTargets(result().templates.observability)
        .targets.filter((t) => t.dimension === 'FunctionName')
        .map((t) => t.value),
    );
    expect(named.filter((n) => !shown.has(n))).toEqual([]);
  });

  it('section 16 the target check catches a name that no stack creates', () => {
    const known = created();
    expect(known.DomainName?.has(`spur-${env}-search`)).toBe(true);
    expect(known.DomainName?.has(`spur-${env}-srch`)).toBe(false);
    expect(known.ScheduleGroup?.has('default')).toBe(true);
  });
});
