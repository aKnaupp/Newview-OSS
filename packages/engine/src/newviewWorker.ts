import { startNewviewWorkerRuntime } from './workerRuntime.js';

if (process.platform === 'win32') {
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
}

startNewviewWorkerRuntime();
