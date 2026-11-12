import { loadConfig } from './config.ts';
import { createApp } from './app.ts';
import { startEsl } from './esl.ts';

try { process.loadEnvFile(); } catch { /* no .env file - use defaults */ }

const config = loadConfig();
const { server, numbering, handleFsEvent, setEsl } = createApp(config);

server.listen(config.port, () => {
  console.log(`LocalPhone server on http://localhost:${config.port}`);
  for (const p of numbering.plans.values()) {
    console.log(`  ${p.country} (+${p.countryCode}) support line: ${numbering.display(`+${p.countryCode}${p.supportNsn}`)}`);
  }
  console.log('  Internal network only - no PSTN, no emergency calling.');
});

if (config.eslPassword) {
  setEsl(startEsl({ host: config.eslHost, port: config.eslPort, password: config.eslPassword, onEvent: handleFsEvent }));
} else {
  console.log('  FreeSWITCH event socket disabled (set LOCALPHONE_ESL_PASSWORD for voicemail/missed-call alerts)');
}
