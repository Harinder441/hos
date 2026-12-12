import { freemem, loadavg, totalmem, uptime } from 'node:os';

export default {
  title: 'Memory',
  about: 'Memory in use and load on this computer',
  size: { w: 1, h: 2 },
  every: '1h',
  async load() {
    const used = totalmem() - freemem();
    const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
    return {
      gauges: [{ label: 'Memory in use', pct: (used / totalmem()) * 100, value: `${gb(used)} of ${gb(totalmem())}` }],
      rows: [
        { text: 'Load, 1 min', meta: loadavg()[0].toFixed(2) },
        { text: 'Up for', meta: `${Math.floor(uptime() / 86400)} d ${Math.floor((uptime() % 86400) / 3600)} h` },
      ],
    };
  },
};
