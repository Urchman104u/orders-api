import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CONTENT_TYPE, Counter, Gauge, Histogram, Registry } from '../src/metrics.js';

describe('Counter', () => {
  it('renders 0 for an unlabelled counter that never fired', () => {
    assert.equal(new Counter('jobs_total', 'Jobs.').render(), '# HELP jobs_total Jobs.\n# TYPE jobs_total counter\njobs_total 0\n');
  });

  it('accumulates per label set', () => {
    const counter = new Counter('req_total', 'Requests.', ['method', 'status']);
    counter.inc({ method: 'GET', status: '200' });
    counter.inc({ method: 'GET', status: '200' }, 2);
    counter.inc({ status: '500', method: 'POST' });
    assert.equal(counter.get({ method: 'GET', status: '200' }), 3);
    assert.equal(counter.get({ method: 'PUT', status: '200' }), 0);
    assert.match(counter.render(), /req_total\{method="GET",status="200"\} 3\n/);
    assert.match(counter.render(), /req_total\{method="POST",status="500"\} 1\n/);
  });

  it('refuses to go down or to take the wrong labels', () => {
    const counter = new Counter('c_total', 'C.', ['a']);
    assert.throws(() => counter.inc({ a: 'x' }, -1), /can only increase/);
    assert.throws(() => counter.inc({ b: 'x' }), /expects labels \[a\], got \[b\]/);
    assert.throws(() => counter.inc({}), /expects labels/);
  });

  it('escapes label values and help text', () => {
    const counter = new Counter('e_total', 'Line one\nback\\slash', ['v']);
    counter.inc({ v: 'say "hi"\n\\' });
    const text = counter.render();
    assert.match(text, /# HELP e_total Line one\\nback\\\\slash/);
    assert.ok(text.includes('e_total{v="say \\"hi\\"\\n\\\\"} 1'));
  });
});

describe('Gauge', () => {
  it('sets values and rejects non-finite ones', () => {
    const gauge = new Gauge('temp', 'Temperature.');
    gauge.set({}, 21.5);
    assert.equal(gauge.get(), 21.5);
    assert.match(gauge.render(), /^temp 21.5$/m);
    assert.throws(() => gauge.set({}, Number.NaN), /finite/);
  });

  it('reports 0 for a series it has not seen', () => {
    assert.equal(new Gauge('g', 'G.', ['x']).get({ x: '1' }), 0);
  });
});

describe('Histogram', () => {
  it('renders cumulative buckets, +Inf, sum and count', () => {
    const histogram = new Histogram('lat_seconds', 'Latency.', ['route'], [0.1, 1]);
    histogram.observe({ route: '/a' }, 0.05);
    histogram.observe({ route: '/a' }, 0.5);
    histogram.observe({ route: '/a' }, 3);
    const text = histogram.render();
    assert.match(text, /lat_seconds_bucket\{route="\/a",le="0.1"\} 1\n/);
    assert.match(text, /lat_seconds_bucket\{route="\/a",le="1"\} 2\n/);
    assert.match(text, /lat_seconds_bucket\{route="\/a",le="\+Inf"\} 3\n/);
    assert.match(text, /lat_seconds_sum\{route="\/a"\} 3.55\n/);
    assert.match(text, /lat_seconds_count\{route="\/a"\} 3\n/);
    assert.deepEqual(histogram.get({ route: '/a' }), { sum: 3.55, count: 3 });
    assert.deepEqual(histogram.get({ route: '/b' }), { sum: 0, count: 0 });
  });

  it('validates buckets and observations', () => {
    assert.throws(() => new Histogram('h', 'H.', [], [1, 1]), /strictly increasing/);
    assert.throws(() => new Histogram('h', 'H.', [], []), /strictly increasing/);
    assert.throws(() => new Histogram('h', 'H.', [], [1, Infinity]), /finite/);
    assert.throws(() => new Histogram('h', 'H.', ['le']), /Invalid label name "le"/);
    assert.throws(() => new Histogram('h', 'H.').observe({}, Number.POSITIVE_INFINITY), /finite/);
  });
});

describe('Registry', () => {
  it('validates names and refuses duplicates', () => {
    const registry = new Registry();
    assert.throws(() => registry.counter('bad-name', 'x'), /Invalid metric name/);
    assert.throws(() => registry.gauge('ok', 'x', ['bad-label']), /Invalid label name/);
    registry.counter('dup_total', 'x');
    assert.throws(() => registry.counter('dup_total', 'x'), /already registered/);
  });

  it('runs collectors on every render and concatenates metrics in order', () => {
    const registry = new Registry();
    const gauge = registry.gauge('scrapes', 'Renders seen by the collector.');
    registry.histogram('h_seconds', 'H.');
    let renders = 0;
    registry.addCollector(() => gauge.set({}, ++renders));
    registry.render();
    const text = registry.render();
    assert.match(text, /^scrapes 2$/m);
    assert.ok(text.indexOf('scrapes') < text.indexOf('h_seconds'));
    assert.match(CONTENT_TYPE, /version=0.0.4/);
  });

  it('formats infinities the Prometheus way', () => {
    const gauge = new Gauge('x', 'X.');
    gauge.series.set(gauge.key({}), Infinity);
    assert.match(gauge.render(), /^x \+Inf$/m);
    gauge.series.set(gauge.key({}), -Infinity);
    assert.match(gauge.render(), /^x -Inf$/m);
  });
});
