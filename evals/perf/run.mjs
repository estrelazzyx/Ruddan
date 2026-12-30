import { parseArgs } from 'node:util';
import { check, render, serverLimits } from './metrics.mjs';
import { serverSuite } from './server.mjs';

const { values } = parseArgs({ options: { json: { type: 'boolean' }, web: { type: 'boolean' } } });
try {
  const { metrics, samples } = await serverSuite();
  const checks = check(metrics, serverLimits);
  if (values.web) {
    const { webSuite, webLimits } = await import('./browser.mjs');
    const browser = await webSuite();
    checks.push(...check(browser.metrics, webLimits));
    samples.browser = browser.samples;
  }
  const report = {
    schema: 1, node: process.version, platform: process.platform, arch: process.arch,
    web: !!values.web, pass: checks.every(c => c.pass), checks, samples,
  };
  console.log(values.json ? JSON.stringify(report, null, 2) : render(report));
  if (!report.pass) process.exitCode = 1;
} catch (error) {
  if (values.json) console.log(JSON.stringify({ schema: 1, pass: false, error: error.message }));
  else console.error(error);
  process.exitCode = 1;
}
