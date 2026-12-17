import app from './app';
import config from './config';
import { recoverPending } from './services/outboundService';
import { startSftpPolling } from './services/sftpService';

if (require.main === module) {
  let stopSftpPolling = (): void => undefined;
  const server = app.listen(config.port, async () => {
    stopSftpPolling = startSftpPolling();
    console.log(`Supplier mock listening on :${config.port}`);
    console.log('  POST /po | /cxml | /cxml/punchout | /oci/login | /edi/x12 | /edi/edifact | GET /admin/* | GET /docs');
    try {
      await recoverPending();
    } catch (error) {
      console.error('Pending outbound recovery failed:', error);
    }
  });

  const shutdown = (): void => {
    stopSftpPolling();
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

export default app;
