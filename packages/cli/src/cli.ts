#!/usr/bin/env node
import { formatUsageText, parseCliArgs, resolveCliVersion } from './args.js';

if (process.platform === 'win32') {
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
}

const handlePipeError = (err: NodeJS.ErrnoException) => {
  if (err.code === 'EPIPE') {
    process.exit(process.exitCode ?? 0);
  }
  throw err;
};
process.stdout.on('error', handlePipeError);
process.stderr.on('error', handlePipeError);

const argv = process.argv.slice(2);
const parsed = parseCliArgs(argv);
const wantJson = parsed.parsed ? parsed.parsed.flags.json === true : argv.includes('--json');

if (parsed.parsed?.flags.help === true) {
  if (wantJson) {
    process.stdout.write(
      JSON.stringify({
        apiVersion: 1,
        command: 'help',
        status: 'ok',
        exitCode: 0,
        diagnostics: [],
        data: { usage: formatUsageText() },
      }) + '\n',
    );
  } else {
    process.stdout.write(formatUsageText());
  }
  process.exitCode = 0;
} else if (
  parsed.parsed?.flags.version === true &&
  parsed.parsed.positionals.length === 0 &&
  Object.keys(parsed.parsed.flags).every(k => k === 'version' || k === 'json')
) {
  const version = resolveCliVersion();
  if (wantJson) {
    process.stdout.write(
      JSON.stringify({
        apiVersion: 1,
        command: 'version',
        status: 'ok',
        exitCode: 0,
        diagnostics: [],
        data: { version },
      }) + '\n',
    );
  } else {
    process.stdout.write(`${version}\n`);
  }
  process.exitCode = 0;
} else {
  const { main } = await import('./cliRunner.js');
  await main(argv);
}
