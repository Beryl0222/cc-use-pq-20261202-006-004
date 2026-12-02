import { InspectionStore, portNumber } from './store.js';
import { createInspectionServer } from './http.js';

function start() {
  const port = portNumber(process.env.PORT ?? '8080');
  const store = new InspectionStore(process.env.FILM_DB ?? ':memory:');
  const server = createInspectionServer(store);
  server.once('error', error => {
    console.error(error.message);
    store.close();
    process.exitCode = 1;
  });
  const stop = () => server.close(() => store.close());
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    if (address && typeof address !== 'string') {
      console.log('薄膜双光路线扫工作台 http://127.0.0.1:' + address.port);
    }
  });
}
try {
  start();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
