// Loaded into the server process by test/load.mjs (node --import). It measures
// how busy the server is from the inside and reports to the load test over IPC.
// It changes nothing in the server.
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

if (process.send) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  let cpu = process.cpuUsage();
  let at = process.hrtime.bigint();
  let elu = performance.eventLoopUtilization();
  setInterval(() => {
    const now = process.hrtime.bigint();
    const used = process.cpuUsage(cpu);
    const elapsedUs = Number(now - at) / 1000;
    process.send({
      probe: true,
      // Event-loop delay: how late the server is in handling anything. Near 0 is idle.
      loopP50: delay.percentile(50) / 1e6,
      loopP99: delay.percentile(99) / 1e6,
      loopMax: delay.max / 1e6,
      cpu: ((used.user + used.system) / elapsedUs) * 100, // % of one CPU core
      rssMb: process.memoryUsage().rss / 1048576,
      // Share of the time the server was busy running code rather than waiting.
      busy: performance.eventLoopUtilization(elu).utilization * 100,
    });
    delay.reset();
    cpu = process.cpuUsage();
    elu = performance.eventLoopUtilization();
    at = now;
  }, 1000).unref();
  // The load test asks the server to stop this way, so --cpu-prof can save its profile.
  process.on('message', (m) => m === 'exit' && process.exit(0));
}
