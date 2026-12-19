// A small Prometheus metrics registry (text exposition format 0.0.4).
//
// Written in-house so the service has zero runtime dependencies: nothing to
// patch, nothing for the image scanner to flag, nothing in the supply chain.
// It supports exactly what the service needs: counters, gauges, histograms
// and collectors that refresh values at scrape time.

export const DEFAULT_BUCKETS = Object.freeze([0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]);
export const CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const escapeHelp = (text) => text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
const escapeLabel = (value) => String(value).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');

function formatNumber(value) {
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  return String(value);
}

class Metric {
  constructor(type, name, help, labelNames) {
    if (!METRIC_NAME.test(name)) {
      throw new Error(`Invalid metric name "${name}"`);
    }
    for (const label of labelNames) {
      if (!LABEL_NAME.test(label) || label === 'le') {
        throw new Error(`Invalid label name "${label}" on ${name}`);
      }
    }
    this.type = type;
    this.name = name;
    this.help = help;
    this.labelNames = Object.freeze([...labelNames]);
    this.series = new Map();
  }

  key(labels) {
    const given = Object.keys(labels);
    if (given.length !== this.labelNames.length || given.some((label) => !this.labelNames.includes(label))) {
      throw new Error(`${this.name} expects labels [${this.labelNames.join(', ')}], got [${given.join(', ')}]`);
    }
    return JSON.stringify(this.labelNames.map((label) => String(labels[label])));
  }

  labelString(values, extra = []) {
    const pairs = this.labelNames.map((label, index) => [label, values[index]]).concat(extra);
    if (pairs.length === 0) return '';
    return `{${pairs.map(([label, value]) => `${label}="${escapeLabel(value)}"`).join(',')}}`;
  }

  header() {
    return `# HELP ${this.name} ${escapeHelp(this.help)}\n# TYPE ${this.name} ${this.type}\n`;
  }
}

export class Counter extends Metric {
  constructor(name, help, labelNames = []) {
    super('counter', name, help, labelNames);
  }

  inc(labels = {}, value = 1) {
    if (!(value >= 0)) {
      throw new Error(`${this.name}: a counter can only increase`);
    }
    const key = this.key(labels);
    this.series.set(key, (this.series.get(key) ?? 0) + value);
  }

  get(labels = {}) {
    return this.series.get(this.key(labels)) ?? 0;
  }

  render() {
    let out = this.header();
    if (this.series.size === 0 && this.labelNames.length === 0) {
      return `${out}${this.name} 0\n`;
    }
    for (const [key, value] of this.series) {
      out += `${this.name}${this.labelString(JSON.parse(key))} ${formatNumber(value)}\n`;
    }
    return out;
  }
}

export class Gauge extends Metric {
  constructor(name, help, labelNames = []) {
    super('gauge', name, help, labelNames);
  }

  set(labels, value) {
    if (!Number.isFinite(value)) {
      throw new Error(`${this.name}: gauge value must be a finite number`);
    }
    this.series.set(this.key(labels), value);
  }

  get(labels = {}) {
    return this.series.get(this.key(labels)) ?? 0;
  }

  render() {
    let out = this.header();
    for (const [key, value] of this.series) {
      out += `${this.name}${this.labelString(JSON.parse(key))} ${formatNumber(value)}\n`;
    }
    return out;
  }
}

export class Histogram extends Metric {
  constructor(name, help, labelNames = [], buckets = DEFAULT_BUCKETS) {
    super('histogram', name, help, labelNames);
    if (buckets.length === 0 || buckets.some((bound, i) => !Number.isFinite(bound) || (i > 0 && bound <= buckets[i - 1]))) {
      throw new Error(`${name}: buckets must be finite and strictly increasing`);
    }
    this.buckets = Object.freeze([...buckets]);
  }

  observe(labels, value) {
    if (!Number.isFinite(value)) {
      throw new Error(`${this.name}: observed value must be a finite number`);
    }
    const key = this.key(labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = { counts: new Array(this.buckets.length).fill(0), sum: 0, count: 0 };
      this.series.set(key, entry);
    }
    const index = this.buckets.findIndex((bound) => value <= bound);
    if (index >= 0) entry.counts[index] += 1;
    entry.sum += value;
    entry.count += 1;
  }

  get(labels = {}) {
    const entry = this.series.get(this.key(labels));
    return entry ? { sum: entry.sum, count: entry.count } : { sum: 0, count: 0 };
  }

  render() {
    let out = this.header();
    for (const [key, entry] of this.series) {
      const values = JSON.parse(key);
      let cumulative = 0;
      this.buckets.forEach((bound, i) => {
        cumulative += entry.counts[i];
        out += `${this.name}_bucket${this.labelString(values, [['le', formatNumber(bound)]])} ${cumulative}\n`;
      });
      out += `${this.name}_bucket${this.labelString(values, [['le', '+Inf']])} ${entry.count}\n`;
      out += `${this.name}_sum${this.labelString(values)} ${formatNumber(entry.sum)}\n`;
      out += `${this.name}_count${this.labelString(values)} ${entry.count}\n`;
    }
    return out;
  }
}

export class Registry {
  #metrics = new Map();
  #collectors = [];

  counter(name, help, labelNames) {
    return this.#register(new Counter(name, help, labelNames));
  }

  gauge(name, help, labelNames) {
    return this.#register(new Gauge(name, help, labelNames));
  }

  histogram(name, help, labelNames, buckets) {
    return this.#register(new Histogram(name, help, labelNames, buckets));
  }

  // Collectors run on every scrape, for values that are cheaper to read on
  // demand than to keep up to date (memory, store size).
  addCollector(collect) {
    this.#collectors.push(collect);
  }

  render() {
    for (const collect of this.#collectors) {
      collect();
    }
    return [...this.#metrics.values()].map((metric) => metric.render()).join('');
  }

  #register(metric) {
    if (this.#metrics.has(metric.name)) {
      throw new Error(`Metric "${metric.name}" is already registered`);
    }
    this.#metrics.set(metric.name, metric);
    return metric;
  }
}
